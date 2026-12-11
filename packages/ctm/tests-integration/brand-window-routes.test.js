'use strict';
// @test-inputs: ../server.js ../server/

// The brand-window ROUTE SURFACE (lib/api/brand-window-routes.js), driven through the REAL api-router
// dispatch — no handler is called directly and no fetch/socket is involved anywhere in this file.
// BOOT-FAITHFUL: the boot site (server/init/03.js:178-179) is `require(...)` + `register()` and
// NOTHING ELSE — it never calls `configure()`. So `before()` below calls `register()` only, and every
// test in this file reaches the handler on that unconfigured path: the module parses the caller's
// body with its OWN reader and writes its own JSON. An injected reader would be evidence about a
// wiring the server does not have, which is exactly the defect this file now pins shut. The optional
// `configure()` seam is still exercised — once, explicitly, in its own test at the top, which says so.
// The three routes are reachable through the dispatch and answer the control plane's own
// result verbatim (the open refusal, the close, the read).
// open calls the module's exported `openBrandWindow` — not a re-implementation — and hands
// it the caller's `peers`, `opener` and `ttlMs` unchanged. Proven by REPLACING that export
// and observing the exact argument object the route passes (and by the two arguments the
// refusal itself reflects: `detail.unmet` carries `ttl_invalid` / `brand_not_in_family` iff
// the caller sent a bad `ttlMs` / `peers`), then restoring it.
// A refusal is 409 and preserves `code` and `detail.unmet`; a malformed body is 400 and the
// module is never reached.
// Nothing dials: asserted STRUCTURALLY (the module's only require specifiers are the router
// and the control plane — no http/https/net/dns/tls client at all) and BEHAVIOURALLY (all
// three routes still answer with `http.request`, `https.request` and `fetch` replaced by a
// throwing trap).
// The write bodies are parsed on the unconfigured path: every test below drives
// `register()` alone and observes the module's exported `openBrandWindow` / `closeBrandWindow`
// receiving the caller's actual `peers` / `opener` / `ttlMs` / `reason`.
// `invalid_json_body` (400) and `request_body_too_large` (413) hold on that same
// unconfigured path, with the module's export never reached (call-count spy).
// The capability flag `CTM_BRAND_WINDOW` stays OFF here, so this build's expected answer holds:
// `openBrandWindow` refuses with its own named code and `detail.unmet` listing every unmet
// precondition. Both env vars this file touches are set in `before()` and restored in `after()`
// (No `process.env` writes at module top level); `CTM_STORAGE_CONTROL_DIR` is pointed at a
// scratch directory so the migration signal the control plane reads can never reach a real data home
// (Nothing is written in-tree, no port is bound).
// Run (from packages/ctm/): node bin/run-test-suite.js tests-integration/brand-window-routes.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const { dispatchApi, listRegisteredRoutes } = require('../lib/api-router');
const brandWindowApi = require('../lib/api/brand-window-routes');
const control = require('../lib/brand-window-control');
const { getHttpAuthRule, authorize } = require('../lib/auth-rules');
const { extractFunctionSource, readLogicalSource } = require('../tests/helpers/source-slice.js');
// The project directory comes from the tree's own resolver, never a literal directory name.
const { projectDirs } = require('../../../tools/lib-repo-layout.js');
const { familySpellings } = require('@memda/shared/brand-family');
const { STORAGE_BRAND: MINE } = require('@memda/shared/storage-brand');

const MODULE_FILE = path.join(__dirname, '..', 'lib', 'api', 'brand-window-routes.js');
// A peer brand THIS BUILD can spell, read from the brand table the control plane itself reads (never
// a second literal): `normalisePeerBrands` accepts any spelling of the family.
const PEER = familySpellings(MINE).find((spelling) => spelling !== MINE) || MINE;
const OPEN_PATH = '/api/brand-window/open';
const CLOSE_PATH = '/api/brand-window/close';
const READ_PATH = '/api/brand-window';

// The server's OWN body reader (server.js `readJsonRequestBody`), extracted and run exactly as
// lib/api/memory-sync-routes.js's integration file does. It is used by ONE test — the optional
// `configure()` seam proof — and by nothing else: the boot path does not inject it (server/init/03.js
// calls `register()` only), so the 400/413 pins below run against the module's own reader.
const SERVER_SOURCE = readLogicalSource(path.join(projectDirs().ctm, 'server.js'));
const readerContext = { Buffer };
vm.runInNewContext(
  `${extractFunctionSource(SERVER_SOURCE, 'readJsonRequestBody', { kind: 'function' }).text}\nthis.readJsonRequestBody = readJsonRequestBody;`,
  readerContext,
);
const rawReader = readerContext.readJsonRequestBody;
assert.equal(typeof rawReader, 'function', 'server.js readJsonRequestBody was extracted');
const realReadJsonRequestBody = async (req, options) => JSON.parse(JSON.stringify(await rawReader(req, options)));

let testDir = null;
let savedControlDir = null;
let savedFlag = null;

function makeReq({ method = 'GET', chunks = [] } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = {};
  req.socket = { remoteAddress: '127.0.0.1' };
  setImmediate(() => {
    for (const chunk of chunks) req.emit('data', Buffer.from(chunk));
    req.emit('end');
  });
  req.destroy = () => {};
  return req;
}

function makeRes() {
  const res = { status: null, body: null, raw: '', ended: false, headers: {} };
  res.writeHead = (status, headers = {}) => { res.status = status; res.headers = { ...res.headers, ...headers }; res.headersSent = true; return res; };
  res.end = (chunk) => {
    if (chunk) res.raw += chunk;
    res.ended = true;
    try { res.body = JSON.parse(res.raw || 'null'); } catch { res.body = null; }
  };
  res.headersSent = false;
  return res;
}

async function invoke(method, url, { chunks = [] } = {}) {
  const res = makeRes();
  const req = makeReq({ method, chunks });
  const handled = await dispatchApi(req, res, new URL(url, 'http://127.0.0.1'));
  assert.equal(handled, true, `${method} ${url} is registered and answered by the router`);
  return res;
}

test.before(() => {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-brand-window-routes-'));
  savedControlDir = process.env.CTM_STORAGE_CONTROL_DIR;
  savedFlag = process.env.CTM_BRAND_WINDOW;
  // The migration signal the control plane reads lives under this dir by default (a real data home);
  // point it at the scratch dir and keep the capability flag OFF, which is this build's default.
  process.env.CTM_STORAGE_CONTROL_DIR = path.join(testDir, 'control');
  delete process.env.CTM_BRAND_WINDOW;
  // THE WHOLE BOOT WIRING, and nothing else — server/init/03.js:178-179. No configure(): the module
  // must parse and answer by itself, and every test below observes that it does.
  brandWindowApi.register();
});

test.after(() => {
  if (savedControlDir === undefined) delete process.env.CTM_STORAGE_CONTROL_DIR;
  else process.env.CTM_STORAGE_CONTROL_DIR = savedControlDir;
  if (savedFlag === undefined) delete process.env.CTM_BRAND_WINDOW;
  else process.env.CTM_BRAND_WINDOW = savedFlag;
  if (testDir) fs.rmSync(testDir, { recursive: true, force: true });
});

// --- the optional configure() seam: a seam proof, NOT evidence about boot --------------------------

test('the OPTIONAL configure() seam: an injected reader/sender wins over the module\'s own', async () => {
  const seen = [];
  // Named as a seam proof on purpose. Boot does not do this (server/init/03.js calls register() only),
  // so this test is DELIBERATELY not evidence about boot — every other test in this file is.
  brandWindowApi.configure({
    readJsonRequestBody: async (req, options) => { seen.push(['read', options]); return realReadJsonRequestBody(req, options); },
    sendJsonResponse: (res, status, payload) => {
      seen.push(['send', status]);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    },
  });
  try {
    const res = await invoke('POST', OPEN_PATH, { chunks: [JSON.stringify({ peers: [PEER], opener: 'seam', ttlMs: 60_000 })] });
    assert.deepEqual(seen[0], ['read', { limitBytes: 16 * 1024 }], 'the injected reader is used, with the route\'s own cap');
    assert.deepEqual(seen[1], ['send', 409], 'the injected sender is used');
    assert.equal(res.status, 409);
  } finally {
    brandWindowApi.configure({}); // unconfigure it again: the boot shape every other test runs in
  }
});

// --- the open refusal, verbatim -----------------------------------------------------

test('POST /open is dispatched and answers the control plane\'s own refusal with 409', async () => {
  assert.equal(control.BRAND_WINDOW_ENABLED(), false, 'fixture precondition: the capability flag is off in this build');
  const args = { peers: [PEER], opener: 'owner-loopback', ttlMs: 60_000 };
  // HERMETIC, and it has to be stated. Two of the four preconditions are receipts read by a HARDCODED
  // path under `<repo>/.memda/receipts/` (lib/brand-window-control.js:138, :144 — `proof_not_green` ->
  // brand-window-stage1-proof.json, `harness_not_green` -> fleet-cross-build.json). `.memda/` is
  // git-ignored, so this case cannot establish "empty scratch receipts dir" by anything it does: a real
  // run on this disk leaves a green receipt that silently clears `harness_not_green` and the expected
  // `detail.unmet` below becomes ambient state. SUPPLY both seams instead — a supplied seam is the
  // caller's own assertion (lib/brand-window-control.js:126-132), so a NON-green verdict refuses for
  // real and deterministically, with the fail-closed rule untouched (a missing or unreadable artefact
  // is still a real refusal, never `unverifiable` and never green). The route calls the module export
  // with no `deps`, so supplying them means wrapping that export for the duration of this case; the
  // direct call below goes through the SAME wrapper, so both paths receive the same args.
  const notGreenReceipts = {
    proofReceipt: () => ({ ok: false, reason: 'test fixture: no green stage-1 proof receipt is asserted here' }),
    harnessReceipt: () => ({ ok: false, reason: 'test fixture: no green cross-build harness receipt is asserted here' }),
  };
  const realOpen = control.openBrandWindow;
  let seenArgs = null;
  control.openBrandWindow = (openArgs) => { seenArgs = openArgs; return realOpen(openArgs, notGreenReceipts); };
  let res;
  try {
    res = await invoke('POST', OPEN_PATH, { chunks: [JSON.stringify(args)] });
    assert.deepEqual(seenArgs, args, 'the route passes the caller\'s args to the module export unchanged');
    // The module's result object, verbatim — compared against a DIRECT call of the module's export.
    assert.deepEqual(res.body, control.openBrandWindow(args));
  } finally {
    control.openBrandWindow = realOpen;
  }
  assert.equal(res.status, 409, 'a refusal is a STATE refusal, never a 400');
  assert.equal(res.body.ok, false);
  assert.equal(res.body.code, 'window_disabled');
  // Contract (see tests/brand-window-control.test.js): three of the four preconditions have a
  // reader source, so on this idle node -- flag off, both receipt seams supplied NON-green, no join
  // running -- each is a real refusal EXCEPT `join_in_flight`, whose LOCAL reader reports the honest
  // green and so leaves `detail.unmet`. `peer_not_live` is the ONE code with no local source
  // (`local: null`) and is therefore the only entry in `detail.unverifiable`. Both lists arrive from the
  // control plane untouched.
  const preconditionCodes = control.UNVERIFIABLE_PRECONDITIONS.map((pre) => pre.code);
  const withoutLocalSource = control.UNVERIFIABLE_PRECONDITIONS.filter((pre) => pre.local === null).map((pre) => pre.code);
  assert.deepEqual(withoutLocalSource, ['peer_not_live'], 'fixture precondition: exactly one precondition has no local source in this tree');
  assert.deepEqual(
    res.body.detail.unmet,
    ['window_disabled', ...preconditionCodes.filter((code) => code !== 'join_in_flight')],
    'every locally-measured precondition but the honest-green join reader is unmet, after the flag-off code',
  );
  assert.deepEqual(res.body.detail.unverifiable, withoutLocalSource);
  assert.equal(res.body.detail.retryable, false);
});

test('a malformed body is 400 on the unconfigured boot path, and the control plane is never reached', async () => {
  const seen = [];
  const realOpen = control.openBrandWindow;
  control.openBrandWindow = (args) => { seen.push(args); return realOpen(args); };
  try {
    for (const raw of ['{nope', '[]', '"a string"', '7']) {
      const res = await invoke('POST', OPEN_PATH, { chunks: [raw] });
      assert.equal(res.status, 400, `body ${JSON.stringify(raw)}`);
      assert.deepEqual(res.body, { ok: false, error: 'invalid_json_body' });
    }
    assert.deepEqual(seen, [], 'a malformed body never reaches the module');
  } finally {
    control.openBrandWindow = realOpen;
  }
});

test('a body over the route\'s own cap is 413 on the unconfigured boot path, and the control plane is never reached', async () => {
  const realOpen = control.openBrandWindow;
  let reached = 0;
  control.openBrandWindow = (args) => { reached += 1; return realOpen(args); };
  try {
    const res = await invoke('POST', OPEN_PATH, { chunks: [JSON.stringify({ pad: 'x'.repeat(16 * 1024 + 64) })] });
    assert.equal(res.status, 413);
    assert.deepEqual(res.body, { ok: false, error: 'request_body_too_large' });
    assert.equal(reached, 0, 'an over-cap body never reaches the module');
  } finally {
    control.openBrandWindow = realOpen;
  }
});

// --- the caller's arguments reach the module's own export unchanged --------------------------

test('/open calls the module\'s exported openBrandWindow with peers, opener and ttlMs unchanged — on the UNCONFIGURED boot path', async () => {
  const realOpen = control.openBrandWindow;
  let seen = null;
  // Replacing the EXPORT is the check that matters: a re-implementation inside the route module would
  // ignore this replacement, and the argument object below would never be observed.
  control.openBrandWindow = (args) => { seen = args; return { ok: true, window: { open: true, node: 'spy' } }; };
  try {
    const res = await invoke('POST', OPEN_PATH, { chunks: [JSON.stringify({ peers: [PEER], opener: 'owner-loopback', ttlMs: 1_234 })] });
    assert.deepEqual(seen, { peers: [PEER], opener: 'owner-loopback', ttlMs: 1_234 });
    assert.equal(res.status, 200, 'an ok:true result is a 200');
    assert.deepEqual(res.body, { ok: true, window: { open: true, node: 'spy' } }, 'the module\'s result goes out verbatim');
  } finally {
    control.openBrandWindow = realOpen;
  }
});

test('the refusal itself reflects the caller\'s ttlMs and peers', async () => {
  const bad = await invoke('POST', OPEN_PATH, { chunks: [JSON.stringify({ peers: ['not-a-brand'], opener: 'o', ttlMs: 10 })] });
  assert.ok(bad.body.detail.unmet.includes('ttl_invalid'), 'ttlMs 10 is below the module\'s floor');
  assert.ok(bad.body.detail.unmet.includes('brand_not_in_family'), "'not-a-brand' is outside this build's family");
  assert.deepEqual(bad.body, control.openBrandWindow({ peers: ['not-a-brand'], opener: 'o', ttlMs: 10 }));

  const good = await invoke('POST', OPEN_PATH, { chunks: [JSON.stringify({ peers: [PEER], opener: 'o', ttlMs: 60_000 })] });
  assert.equal(good.body.detail.unmet.includes('ttl_invalid'), false);
  assert.equal(good.body.detail.unmet.includes('brand_not_in_family'), false);
  assert.deepEqual(good.body, control.openBrandWindow({ peers: [PEER], opener: 'o', ttlMs: 60_000 }));
});

// --- close and read -------------------------------------------------------------------------

test('POST /close answers 200 with the module\'s own result and passes `reason` through, unconfigured', async () => {
  const realClose = control.closeBrandWindow;
  let seen = null;
  const sentinel = { ok: true, closedAt: '2000-01-01T00:00:00.000Z', wasOpen: true };
  control.closeBrandWindow = (args) => { seen = args; return sentinel; };
  try {
    const res = await invoke('POST', CLOSE_PATH, { chunks: [JSON.stringify({ reason: 'done' })] });
    assert.deepEqual(seen, { reason: 'done' });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, sentinel, 'the module\'s result goes out verbatim');
    assert.deepEqual(Object.keys(res.body).sort(), ['closedAt', 'ok', 'wasOpen']);
  } finally {
    control.closeBrandWindow = realClose;
  }
});

test('closing a window that is not open is a 200 and idempotent, twice over', async () => {
  for (let i = 0; i < 2; i += 1) {
    const res = await invoke('POST', CLOSE_PATH, { chunks: [JSON.stringify({ reason: `call-${i}` })] });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.wasOpen, false, 'this build has no open window to close');
    assert.ok(Number.isFinite(Date.parse(res.body.closedAt)), 'closedAt is the module\'s own ISO instant');
  }
});

test('GET /api/brand-window answers 200 with resolveBrandWindow verbatim, in the closed state', async () => {
  const res = await invoke('GET', READ_PATH);
  assert.equal(res.status, 200, 'a closed window is a normal reading, not a refusal');
  assert.deepEqual(res.body, control.resolveBrandWindow());
  assert.equal(res.body.open, false);
  assert.equal(res.body.reason, 'window_disabled');
  assert.deepEqual(res.body.acceptedBrands, []);
});

// --- nothing dials --------------------------------------------------------------------------

test('the route module requires no network client at all (structural)', () => {
  const source = fs.readFileSync(MODULE_FILE, 'utf8');
  const specifiers = [...source.matchAll(/require\(\s*'([^']+)'\s*\)/g)].map((m) => m[1]);
  assert.deepEqual(
    [...new Set(specifiers)].sort(),
    ['../api-router', '../brand-window-control'],
    'the module\'s only requires are the router and the control plane — no http/https/net/dns/tls client',
  );
  for (const token of ['node:http', 'node:https', 'node:net', 'node:dns', 'node:tls', 'fetch(']) {
    assert.equal(source.includes(token), false, `${token} must not appear in the route module`);
  }
});

test('all three routes answer with http.request, https.request and fetch trapped', async () => {
  const realHttpRequest = http.request;
  const realHttpsRequest = https.request;
  const realFetch = globalThis.fetch;
  const trap = () => { throw new Error('a brand-window route dialled'); };
  http.request = trap;
  https.request = trap;
  globalThis.fetch = trap;
  try {
    const open = await invoke('POST', OPEN_PATH, { chunks: [JSON.stringify({ peers: [PEER], opener: 'o', ttlMs: 60_000 })] });
    const close = await invoke('POST', CLOSE_PATH, { chunks: [JSON.stringify({ reason: 'o' })] });
    const read = await invoke('GET', READ_PATH);
    assert.equal(open.status, 409);
    assert.equal(close.status, 200);
    assert.equal(read.status, 200);
    assert.equal(read.body.reason, 'window_disabled');
  } finally {
    http.request = realHttpRequest;
    https.request = realHttpsRequest;
    globalThis.fetch = realFetch;
  }
});

// --- the surface is registered once, and its auth rows are the owner's own loopback class ---------

test('the three specs are registered under ONE group, exactly once each', () => {
  const rows = listRegisteredRoutes().filter((route) => route.group === 'brand-window');
  assert.deepEqual(
    rows.map((route) => `${route.method} ${route.spec}`).sort(),
    [`GET ${READ_PATH}`, `POST ${CLOSE_PATH}`, `POST ${OPEN_PATH}`],
  );
});

test('each route resolves to its own auth row: owner loopback only, admin on the writes', () => {
  const open = getHttpAuthRule('POST', OPEN_PATH);
  const close = getHttpAuthRule('POST', CLOSE_PATH);
  const read = getHttpAuthRule('GET', READ_PATH);
  for (const rule of [open, close, read]) {
    assert.ok(rule, 'a route with no rule is 403 auth_rule_missing by design — the rows must exist');
    assert.equal(rule.loopbackOnly, true, 'a window opens on the owner\'s own machine only');
    assert.equal(!!rule.peerControl, false, 'no paired machine opens or closes this node\'s window');
    assert.equal(rule.reach, undefined, 'no reach tag: a reach grant is refused by loopbackOnly');
  }
  assert.equal(open.scope, 'admin');
  assert.equal(open.mutation, true);
  assert.equal(close.scope, 'admin');
  assert.equal(close.mutation, true);
  assert.equal(read.scope, 'read');
  assert.equal(read.mutation, false);

  // The same rows as the auth wall evaluates them: the owner's loopback admin is admitted, and both a
  // non-loopback admin and the pool peer bearer are refused before any handler runs.
  assert.equal(authorize({ authenticated: true, isLoopback: true, scopes: new Set(['admin']) }, open, { enforceStepUp: true }).ok, true);
  for (const principal of [
    { authenticated: true, isLoopback: false, scopes: new Set(['admin']) },
    { authenticated: true, isLoopback: false, scopes: new Set(['sync', 'peer-control']) },
  ]) {
    const verdict = authorize(principal, open, { enforceStepUp: true });
    assert.equal(verdict.ok, false);
    assert.equal(verdict.code, 'loopback_only');
  }
});
