'use strict';

// The "restart when idle" intent's
// HTTP handlers — the requester fence, the detached launch (and its idempotence)
// DELETE's pid+token-guarded SIGTERM, the ONE `/expired` notice, `dev_instance` NOT refusing, and
// `no_env` refusing.
//
// The handlers are driven DIRECTLY (the pattern tests-integration/api-restart-requester.test.js uses):
// a fake `req`/`res`, and every collaborator injected through `configure()` — no process, no port.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { binScript } = require('@memda/shared/repo-root');

const api = require('../lib/api/restart-intent');
const fleetApply = require('../../../tools/fleet-apply');

let tmpRoot = '';
let seq = 0;

test.before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-restart-intent-api-'));
});

test.after(() => {
  api.resetForTest();
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
});

// One request object whose `data`/`end` events fire on the next tick, so the handler's body read
// resolves without a real socket.
function makeReq({ headers = {}, body = '', remoteAddress = '127.0.0.1' } = {}) {
  const listeners = {};
  const req = {
    headers,
    socket: { remoteAddress },
    on(event, cb) { (listeners[event] || (listeners[event] = [])).push(cb); return req; },
    destroy() {},
  };
  setImmediate(() => {
    if (body) for (const cb of listeners.data || []) cb(Buffer.from(body));
    for (const cb of listeners.end || []) cb();
  });
  return req;
}

function makeRes() {
  const res = {
    status: 0,
    headers: null,
    raw: '',
    json: null,
    writeHead(status, headers) { res.status = status; res.headers = headers; return res; },
    end(chunk) {
      res.raw = chunk == null ? '' : String(chunk);
      try { res.json = JSON.parse(res.raw); } catch { res.json = null; }
    },
  };
  return res;
}

// A fresh, fully-specified env per test so nothing touches the real data dir or ledger.
function setupEnv(overrides = {}) {
  seq += 1;
  const env = {
    CTM_DATA_DIR: path.join(tmpRoot, `data-${seq}`),
    // NOT 3456/3457: the helper URLs are built from this value, so any accidental real request fails
    // with ECONNREFUSED instead of reaching a live CTM/Memda.
    CTM_PORT: '34567',
    CTM_RESTART_INHIBITOR_DIR: path.join(tmpRoot, `reg-${seq}`, 'restart-inhibitors'),
    CTM_RESTART_LEDGER_PATH: path.join(tmpRoot, `ledger-${seq}.jsonl`),
    ...overrides,
  };
  fs.mkdirSync(env.CTM_DATA_DIR, { recursive: true });
  return env;
}

function url(pathname) { return new URL(`http://127.0.0.1${pathname}`); }

test('POST without the requester fence is refused and never launches a helper', async () => {
  const calls = [];
  api.configure({
    env: setupEnv(),
    spawnHelper: (args, launch) => { calls.push([args, launch]); return { pid: 4242 }; },
    readStartToken: () => 'ticks:99',
    log: { log() {}, error() {} },
  });
  const res = makeRes();
  await api.handlePost(makeReq({ body: JSON.stringify({ scope: 'ctm' }) }), res, url('/api/restart/intent'));
  assert.equal(res.status, 409);
  assert.equal(res.json.error, 'restart_requester_required');
  assert.equal(calls.length, 0, 'an unattributed POST must not start a process');
});

test('a valid POST returns {ok,intent,replaced:false} and launches ONCE with --intent <id>', async () => {
  const calls = [];
  const env = setupEnv();
  api.configure({
    env,
    spawnHelper: (args, launch) => { calls.push({ args, launch }); return { pid: 4242 }; },
    readStartToken: (pid) => (pid === 4242 ? 'ticks:99' : null),
    log: { log() {}, error() {} },
  });
  const res = makeRes();
  await api.handlePost(
    makeReq({ headers: { 'x-ctm-restart-requester': 'alice pid=1' }, body: JSON.stringify({ scope: 'ctm', deadline_ms: 3600000 }) }),
    res,
    url('/api/restart/intent'),
  );
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.replaced, false);
  assert.match(res.json.intent.id, /^rint_[0-9a-f]{16}$/);
  assert.equal(res.json.intent.state, 'waiting');
  assert.deepEqual(res.json.intent.helper, { pid: 4242, start_token: 'ticks:99' });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['--idle-restart', '--intent', res.json.intent.id]);
  assert.equal(calls[0].launch.dataDir, env.CTM_DATA_DIR);
});

test('the launch hands the launcher THIS checkout\'s root (the one holding tools/fleet-apply.js)', async () => {
  const launches = [];
  const env = setupEnv();
  api.configure({
    env,
    spawnHelper: (args, launch) => { launches.push(launch); return { pid: 4242 }; },
    readStartToken: () => 'ticks:99',
    isAlive: () => true,
    log: { log() {}, error() {} },
  });
  const res = makeRes();
  await api.handlePost(makeReq({ headers: { 'x-ctm-restart-requester': 'alice pid=1' }, body: '{}' }), res, url('/api/restart/intent'));
  assert.equal(res.status, 200);
  assert.equal(launches.length, 1);
  // lib/fleet-update.js resolves the helper with `binScript('fleet-apply.js', __dirname, { root })`, so
  // this root IS the launcher's tree: one level off and the launch resolves to another checkout (or
  // throws BIN_DIR_NOT_FOUND and refuses as `no_helper`) — a fake spawnHelper can never notice.
  const script = binScript('fleet-apply.js', __dirname, { root: launches[0].repoRoot });
  assert.ok(fs.existsSync(script), `repoRoot ${launches[0].repoRoot} does not hold tools/fleet-apply.js`);
  assert.equal(launches[0].dataDir, env.CTM_DATA_DIR, 'the launch carries the data dir the intent was written under');
});

test('a second POST replaces (same id, new deadline) and does NOT launch a second helper', async () => {
  const calls = [];
  api.configure({
    env: setupEnv(),
    spawnHelper: (args) => { calls.push(args); return { pid: 4242 }; },
    readStartToken: (pid) => (pid === 4242 ? 'ticks:99' : null),
    isAlive: (pid, token) => pid === 4242 && token === 'ticks:99',
    log: { log() {}, error() {} },
  });
  const first = makeRes();
  await api.handlePost(makeReq({ headers: { 'x-ctm-restart-requester': 'alice pid=1' }, body: JSON.stringify({ deadline_ms: 3600000 }) }), first, url('/api/restart/intent'));
  const second = makeRes();
  await api.handlePost(makeReq({ headers: { 'x-ctm-restart-requester': 'alice pid=1' }, body: JSON.stringify({ scope: 'all', deadline_ms: 7200000 }) }), second, url('/api/restart/intent'));
  assert.equal(second.status, 200);
  assert.equal(second.json.replaced, true);
  assert.equal(second.json.intent.id, first.json.intent.id, 'the id is kept');
  assert.equal(second.json.intent.scope, 'all');
  assert.equal(calls.length, 1, 'a live helper means no second launch');
});

test('DELETE SIGTERMs a live helper (pid+token) and marks the intent cancelled', async () => {
  const killed = [];
  api.configure({
    env: setupEnv(),
    spawnHelper: () => ({ pid: 4242 }),
    readStartToken: () => 'ticks:99',
    isAlive: (pid, token) => pid === 4242 && token === 'ticks:99',
    kill: (pid) => { killed.push(pid); },
    log: { log() {}, error() {} },
  });
  await api.handlePost(makeReq({ headers: { 'x-ctm-restart-requester': 'alice pid=1' }, body: '{}' }), makeRes(), url('/api/restart/intent'));
  const res = makeRes();
  await api.handleDelete(makeReq(), res, url('/api/restart/intent'));
  assert.equal(res.status, 200);
  assert.equal(res.json.intent.state, 'cancelled');
  assert.deepEqual(killed, [4242]);
  // A second DELETE finds nothing pending.
  const again = makeRes();
  await api.handleDelete(makeReq(), again, url('/api/restart/intent'));
  assert.equal(again.status, 409);
  assert.equal(again.json.error, 'not_pending');
});

test('DELETE on an empty box is 404 not_found', async () => {
  api.configure({ env: setupEnv(), log: { log() {}, error() {} } });
  const res = makeRes();
  await api.handleDelete(makeReq(), res, url('/api/restart/intent'));
  assert.equal(res.status, 404);
  assert.equal(res.json.error, 'not_found');
});

test('GET reads the current intent (or null)', async () => {
  // `isAlive` is ALWAYS injected: the read applies the `helper_gone` overlay through whatever
  // `isAlive` the handler resolved, and a test that leaves it default reaches the REAL process table —
  // where the fabricated token can never match, so the pending intent would read back `failed`.
  api.configure({
    env: setupEnv(),
    spawnHelper: () => ({ pid: 4242 }),
    readStartToken: () => 'ticks:99',
    isAlive: (pid, token) => pid === 4242 && token === 'ticks:99',
    log: { log() {}, error() {} },
  });
  const empty = makeRes();
  await api.handleGet(makeReq(), empty, url('/api/restart/intent'));
  assert.equal(empty.status, 200);
  assert.equal(empty.json.intent, null);
  await api.handlePost(makeReq({ headers: { 'x-ctm-restart-requester': 'alice pid=1' }, body: '{}' }), makeRes(), url('/api/restart/intent'));
  const res = makeRes();
  await api.handleGet(makeReq(), res, url('/api/restart/intent'));
  assert.equal(res.json.intent.state, 'waiting');
});

test('/expired raises exactly ONE restart_intent_expired notice', async () => {
  const dispatched = [];
  api.configure({
    env: setupEnv(),
    spawnHelper: () => ({ pid: 4242 }),
    readStartToken: () => 'ticks:99',
    isAlive: (pid, token) => pid === 4242 && token === 'ticks:99',
    notify: (payload) => { dispatched.push(payload); return Promise.resolve(); },
    log: { log() {}, error() {} },
  });
  await api.handlePost(makeReq({ headers: { 'x-ctm-restart-requester': 'alice pid=1' }, body: '{}' }), makeRes(), url('/api/restart/intent'));
  const res = makeRes();
  await api.handleExpired(makeReq({ body: JSON.stringify({ intentId: 'rint_ffffffffffffffff' }) }), res, url('/api/restart/intent/expired'));
  assert.equal(res.status, 200);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].category, 'restart_intent_expired');
  assert.equal(dispatched[0].severity, 'high');
  assert.match(dispatched[0].body, /Restart still waiting/);
});

test('a dev_instance env does NOT refuse an intent', async () => {
  const calls = [];
  api.configure({
    env: setupEnv({ CTM_INSTANCE_TAG: 'dev-3' }),
    spawnHelper: (args) => { calls.push(args); return { pid: 7 }; },
    readStartToken: () => 'ticks:7',
    isAlive: (pid, token) => pid === 7 && token === 'ticks:7',
    log: { log() {}, error() {} },
  });
  const res = makeRes();
  await api.handlePost(makeReq({ headers: { 'x-ctm-restart-requester': 'alice pid=1' }, body: '{}' }), res, url('/api/restart/intent'));
  assert.equal(res.status, 200, 'dev_instance must not refuse');
  assert.equal(calls.length, 1);
});

test('a box with no CTM_PORT refuses no_env', async () => {
  const env = setupEnv();
  delete env.CTM_PORT;
  api.configure({ env, spawnHelper: () => ({ pid: 1 }), log: { log() {}, error() {} } });
  const res = makeRes();
  await api.handlePost(makeReq({ headers: { 'x-ctm-restart-requester': 'alice pid=1' }, body: '{}' }), res, url('/api/restart/intent'));
  assert.equal(res.status, 409);
  assert.equal(res.json.reason, 'no_env');
});

// ── Owner status comes ONLY from ownerRestartPrincipal, never from the header ─────────────

test('a requester header claiming owner, ownerAuthOf false → requester.owner === false', async () => {
  api.configure({
    env: setupEnv(),
    spawnHelper: () => ({ pid: 4242 }),
    readStartToken: () => 'ticks:99',
    isAlive: () => true,
    ownerAuthOf: () => ({ ok: false }),
    log: { log() {}, error() {} },
  });
  const res = makeRes();
  await api.handlePost(
    makeReq({ headers: { 'x-ctm-restart-requester': 'owner pid=1' }, body: '{}' }),
    res,
    url('/api/restart/intent'),
  );
  assert.equal(res.status, 200);
  assert.equal(res.json.intent.requester.owner, false, 'a claimed owner label is not ownership');
  assert.equal(res.json.intent.requester.owner_via, 'no_owner_proof');
  assert.equal(res.json.intent.requester.label, 'owner', 'the claimed label is kept for attribution only');
  // The detached helper's requester string names the RECORDED verdict, so a ledger reader can never
  // mistake `owner pid=1` for verified ownership.
  const line = fleetApply.formatIntentRequester(res.json.intent.id, res.json.intent.requester);
  assert.match(line, /owner=false/);
  assert.match(line, /label="owner"/);
});

test('an authenticated owner (ownerAuthOf ok) stores requester.owner === true with the via', async () => {
  api.configure({
    env: setupEnv(),
    spawnHelper: () => ({ pid: 4242 }),
    readStartToken: () => 'ticks:99',
    isAlive: () => true,
    ownerAuthOf: () => ({ ok: true, client: 'owner-session' }),
    log: { log() {}, error() {} },
  });
  const res = makeRes();
  await api.handlePost(
    makeReq({ headers: { 'x-ctm-restart-requester': 'owner pid=1' }, body: '{}' }),
    res,
    url('/api/restart/intent'),
  );
  assert.equal(res.status, 200);
  assert.equal(res.json.intent.requester.owner, true);
  assert.equal(res.json.intent.requester.owner_via, 'owner-session');
  assert.match(fleetApply.formatIntentRequester(res.json.intent.id, res.json.intent.requester), /owner=true/);
});

test('invalid scope / deadline are 400s', async () => {
  api.configure({ env: setupEnv(), spawnHelper: () => ({ pid: 1 }), readStartToken: () => 'ticks:1', isAlive: (pid, token) => pid === 1 && token === 'ticks:1', log: { log() {}, error() {} } });
  const badScope = makeRes();
  await api.handlePost(makeReq({ headers: { 'x-ctm-restart-requester': 'alice pid=1' }, body: JSON.stringify({ scope: 'nope' }) }), badScope, url('/api/restart/intent'));
  assert.equal(badScope.status, 400);
  assert.equal(badScope.json.error, 'invalid_scope');
  const badDeadline = makeRes();
  await api.handlePost(makeReq({ headers: { 'x-ctm-restart-requester': 'alice pid=1' }, body: JSON.stringify({ deadline_ms: 0 }) }), badDeadline, url('/api/restart/intent'));
  assert.equal(badDeadline.status, 400);
  assert.equal(badDeadline.json.error, 'invalid_deadline');
});
