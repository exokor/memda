'use strict';

// The CTM-side ext-caller verifier and its loopback route.
//
//   A verified caller -> { ok:true, id, harness }.
//   pid_dead / uid_mismatch / harness_mismatch (unnamed argv) / cwd_mismatch /
//          worker_nesting_refused -> { ok:false, code:'caller_unverified', failed:<that> }.
//   The auth row is loopback-only: a non-loopback caller is refused `loopback_only`.
//   No worker enumerator -> failed:'unreadable' (fail closed).
//   plus   id_invalid / evidence_missing, the route's 200 verdict + 400 invalid_json, and the
//          three constants have exactly one definition site.
//
// @test-inputs: ../lib/landing/ext-caller.js ../lib/api/landing-caller.js ../lib/auth-rules/init/03.js ../lib/session-create/external-lead.js ../lib/api-router.js

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const {
  EXT_CALLER_ID_RE,
  EXT_CALLER_OPS,
  EXT_CALLER_ATTEST,
  isExtCallerId,
  verifyExtCaller,
} = require('../lib/landing/ext-caller');
const landingCallerApi = require('../lib/api/landing-caller');
const { authorize, getHttpAuthRule } = require('../lib/auth-rules');

// lib/api/landing-caller.js registers its route table through lib/api-router.js, and a `tests/` file
// must not `require('../lib/api-router')` — tools/classify-test-tier.js reads that require as an
// integration signal — nor `require(require.resolve(...))`, which tools/dynamic-require-lint.js counts
// as a computed require. So the router module is stubbed in require.cache for ONE registration and
// the group's real route table is captured (the same idiom as
// tests/landing-owner-merge-route.test.js:98): lib/api/landing-caller.js is re-required against the
// stub (its `registerApiRoutes` binding is destructured at load time), and both cache entries are
// restored so no test after this one sees the stub or the second instance.
function captureLandingCallerRoutes() {
  const Module = require('node:module');
  const routerPath = require.resolve('../lib/api-router');
  const callerPath = require.resolve('../lib/api/landing-caller');
  const savedRouter = require.cache[routerPath];
  const savedCaller = require.cache[callerPath];
  const captured = [];
  const stub = new Module(routerPath, null);
  stub.filename = routerPath;
  stub.loaded = true;
  stub.exports = { registerApiRoutes: (group, routes) => { for (const route of routes) captured.push({ group, ...route }); } };
  require.cache[routerPath] = stub;
  delete require.cache[callerPath];
  try {
    require('../lib/api/landing-caller').register();
  } finally {
    if (savedRouter) require.cache[routerPath] = savedRouter; else delete require.cache[routerPath];
    if (savedCaller) require.cache[callerPath] = savedCaller; else delete require.cache[callerPath];
  }
  return captured;
}

const CTM = path.resolve(__dirname, '..');
const tempDirs = [];
function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
});

const ID = 'ext:claude:abcdefgh1234';
// The live read now also returns a start-time token, and the claim must match it.
const START = 'ticks:900';

// The injected proc: the shape verifyExternalLeadEvidence expects
// ({ platform, currentUserKey, readProc, listWorkerPids }).
function fakeProc({ uid = 4242, cwd = '/lead', argv = ['node', 'claude', '-p'], ppid = 1, workerPids = [], startTime = START } = {}) {
  return {
    platform: 'linux',
    currentUserKey: () => uid,
    readProc: (pid) => (pid === 900 ? { uid, ppid, argv, cwd, startTime } : null),
    listWorkerPids: () => new Set(workerPids),
  };
}

describe('the ext-caller constants', () => {
  test('the id shape, the op allow-list and the vouch are fixed values', () => {
    assert.equal(isExtCallerId('ext:claude:abcdefgh'), true);
    assert.equal(isExtCallerId('ext:codex:01929f00-1234'), true);
    assert.equal(isExtCallerId('ext:gemini:abcdefgh'), false);
    assert.equal(isExtCallerId('ext:claude:short'), false);
    assert.equal(isExtCallerId('claude:abcdefgh'), false);
    assert.equal(isExtCallerId(null), false);
    assert.equal(EXT_CALLER_ID_RE.test('ext:claude:abcdefgh'), true);
    assert.deepEqual([...EXT_CALLER_OPS], ['landing.forward', 'relay.landing.forward']);
    assert.equal(EXT_CALLER_ATTEST, 'ext-v1');
  });
});

describe('verifyExtCaller maps the verifier verdict', () => {
  const dir = makeTempDir('ext-caller-');
  // The one claim shape this suite reuses; `start_time` rides it.
  const claim = (over = {}) => ({ harness: 'claude', pid: 900, cwd: dir, start_time: START, ...over });

  test('a well-formed, matching claim verifies', async () => {
    const result = await verifyExtCaller({}, {
      id: ID,
      callerLead: claim(),
      proc: fakeProc({ cwd: dir }),
    });
    assert.deepEqual(result, { ok: true, id: ID, harness: 'claude' });
  });

  test('pid_dead', async () => {
    const result = await verifyExtCaller({}, {
      id: ID,
      callerLead: claim(),
      proc: { ...fakeProc({ cwd: dir }), readProc: () => null },
    });
    assert.deepEqual(result, { ok: false, code: 'caller_unverified', failed: 'pid_dead' });
  });

  test('uid_mismatch', async () => {
    const result = await verifyExtCaller({}, {
      id: ID,
      callerLead: claim(),
      proc: { ...fakeProc({ cwd: dir }), currentUserKey: () => 9999 },
    });
    assert.deepEqual(result, { ok: false, code: 'caller_unverified', failed: 'uid_mismatch' });
  });

  test('harness_mismatch (the pid argv names no harness — `bash`)', async () => {
    const result = await verifyExtCaller({}, {
      id: ID,
      callerLead: claim(),
      proc: fakeProc({ cwd: dir, argv: ['bash'] }),
    });
    assert.deepEqual(result, { ok: false, code: 'caller_unverified', failed: 'harness_mismatch' });
  });

  test('harness_mismatch (the claim disagrees with the id)', async () => {
    const result = await verifyExtCaller({}, {
      id: ID,
      callerLead: claim({ harness: 'codex' }),
      proc: fakeProc({ cwd: dir }),
    });
    assert.deepEqual(result, { ok: false, code: 'caller_unverified', failed: 'harness_mismatch' });
  });

  test('cwd_mismatch (the process cwd is not the claimed cwd)', async () => {
    const result = await verifyExtCaller({}, {
      id: ID,
      callerLead: claim({ cwd: makeTempDir('ext-caller-other-') }),
      proc: fakeProc({ cwd: dir }),
    });
    assert.deepEqual(result, { ok: false, code: 'caller_unverified', failed: 'cwd_mismatch' });
  });

  // The two new refusal reasons reach the route vocabulary unchanged, so the CLI
  // names WHY a caller was not vouched for (a reused pid, or a claim with no token at all).
  test('start_time_mismatch and start_time_unreadable', async () => {
    const mismatch = await verifyExtCaller({}, {
      id: ID, callerLead: claim({ start_time: 'ticks:899' }), proc: fakeProc({ cwd: dir }),
    });
    assert.deepEqual(mismatch, { ok: false, code: 'caller_unverified', failed: 'start_time_mismatch' });
    const missing = await verifyExtCaller({}, {
      id: ID, callerLead: claim({ start_time: undefined }), proc: fakeProc({ cwd: dir }),
    });
    assert.deepEqual(missing, { ok: false, code: 'caller_unverified', failed: 'start_time_unreadable' });
    const unreadable = await verifyExtCaller({}, {
      id: ID, callerLead: claim(), proc: fakeProc({ cwd: dir, startTime: null }),
    });
    assert.deepEqual(unreadable, { ok: false, code: 'caller_unverified', failed: 'start_time_unreadable' });
  });

  test('worker_nesting_refused (a CTM worker pid in the caller ancestry)', async () => {
    const proc = {
      platform: 'linux',
      currentUserKey: () => 4242,
      // pid 900 -> ppid 500 (a live worker) -> ppid 1
      readProc: (pid) => (pid === 900
        ? { uid: 4242, ppid: 500, argv: ['node', 'claude'], cwd: dir, startTime: START }
        : { uid: 4242, ppid: 1, argv: ['bash'], cwd: '/' }),
      listWorkerPids: () => new Set([500]),
    };
    const result = await verifyExtCaller({}, {
      id: ID,
      callerLead: claim(),
      proc,
    });
    assert.deepEqual(result, { ok: false, code: 'caller_unverified', failed: 'worker_nesting_refused' });
  });

  test('worker_nesting_refused (the NAMED caller pid is itself a live worker)', async () => {
    const proc = {
      platform: 'linux',
      currentUserKey: () => 4242,
      // pid 900 is itself a live worker; its parent (ppid 1) is not. It carries the claim's start-time
      // token, so the start-time check passes and the nesting guard is what refuses.
      readProc: (pid) => (pid === 900 ? { uid: 4242, ppid: 1, argv: ['node', 'claude'], cwd: dir, startTime: START } : null),
      listWorkerPids: () => new Set([900]),
    };
    const result = await verifyExtCaller({}, {
      id: ID,
      callerLead: claim(),
      proc,
    });
    assert.deepEqual(result, { ok: false, code: 'caller_unverified', failed: 'worker_nesting_refused' });
  });

  test('no worker enumerator -> unreadable (fail closed)', async () => {
    const proc = {
      platform: 'linux',
      currentUserKey: () => 4242,
      readProc: () => ({ uid: 4242, ppid: 1, argv: ['node', 'claude'], cwd: dir, startTime: START }),
      listWorkerPids: () => { throw new Error('no worker-session enumerator'); },
    };
    const result = await verifyExtCaller({}, {
      id: ID,
      callerLead: claim(),
      proc,
    });
    assert.deepEqual(result, { ok: false, code: 'caller_unverified', failed: 'unreadable' });
  });

  test('id_invalid: a non-ext id or a wrong shape is refused before any read', async () => {
    let reads = 0;
    const proc = { ...fakeProc({ cwd: dir }), readProc: (pid) => { reads += 1; return { uid: 4242, ppid: 1, argv: ['node', 'claude'], cwd: dir }; } };
    for (const id of ['ext:gemini:abcdefgh', 'ext:claude:short', 'nope', '', null, undefined]) {
      const result = await verifyExtCaller({}, { id, callerLead: { harness: 'claude', pid: 900, cwd: dir }, proc });
      assert.deepEqual(result, { ok: false, code: 'caller_unverified', failed: 'id_invalid' }, `id=${String(id)}`);
    }
    assert.equal(reads, 0, 'no process read runs for an invalid id');
  });

  test('evidence_missing: a missing or malformed caller_lead is refused before any read', async () => {
    let reads = 0;
    const proc = { ...fakeProc({ cwd: dir }), readProc: (pid) => { reads += 1; return null; } };
    const bad = [
      undefined,
      null,
      {},
      { harness: 'claude', pid: 900 },                       // no cwd
      { harness: 'claude', pid: 900, cwd: 'relative/path' }, // cwd not absolute
      { harness: 'claude', pid: '900', cwd: dir },           // pid is a string
      { harness: 'claude', pid: 1, cwd: dir },               // pid is not a session pid
      { harness: '', pid: 900, cwd: dir },                   // blank harness
    ];
    for (const callerLead of bad) {
      const result = await verifyExtCaller({}, { id: ID, callerLead, proc });
      assert.deepEqual(result, { ok: false, code: 'caller_unverified', failed: 'evidence_missing' }, JSON.stringify(callerLead));
    }
    assert.equal(reads, 0, 'no process read runs for a malformed claim');
  });

  test('never throws: an unreadable read is unreadable, not a rejection', async () => {
    const proc = { ...fakeProc({ cwd: dir }), readProc: () => { throw new Error('EACCES'); } };
    const result = await verifyExtCaller({}, { id: ID, callerLead: { harness: 'claude', pid: 900, cwd: dir }, proc });
    assert.deepEqual(result, { ok: false, code: 'caller_unverified', failed: 'unreadable' });
    // A verifier that throws outright is refused too (never propagates).
    const throws = await verifyExtCaller({}, { id: ID, callerLead: { harness: 'claude', pid: 900, cwd: dir }, proc: { platform: 'win32' } });
    assert.equal(throws.ok, false);
    assert.equal(throws.code, 'caller_unverified');
  });
});

describe('the POST /api/landing/caller-verify route', () => {
  test('the route registers exactly once, as a landing-caller POST', () => {
    const rows = captureLandingCallerRoutes().filter((route) => route.path === '/api/landing/caller-verify');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].method, 'POST');
    assert.equal(rows[0].group, 'landing-caller');
    assert.equal(typeof rows[0].handler, 'function');
  });

  function callRoute(bodyText, verify) {
    landingCallerApi.configure({ verify });
    const req = new EventEmitter();
    const res = {
      statusCode: null,
      payload: undefined,
      writeHead(code) { this.statusCode = code; },
      end(body) { this.payload = JSON.parse(body); },
    };
    setImmediate(() => {
      if (bodyText !== undefined) req.emit('data', Buffer.from(bodyText));
      req.emit('end');
    });
    return { req, res, done: landingCallerApi.handleCallerVerify(req, res) };
  }

  test('a verified caller -> 200 { ok:true, caller:{id,harness} }', async () => {
    const { res, done } = callRoute(
      JSON.stringify({ id: ID, caller_lead: { harness: 'claude', pid: 900, cwd: '/x' } }),
      async () => ({ ok: true, id: ID, harness: 'claude' }),
    );
    await done;
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.payload, { ok: true, caller: { id: ID, harness: 'claude' } });
  });

  test('a refused caller is DATA with HTTP 200', async () => {
    const { res, done } = callRoute(
      JSON.stringify({ id: ID, caller_lead: { harness: 'claude', pid: 900, cwd: '/x' } }),
      async () => ({ ok: false, code: 'caller_unverified', failed: 'pid_dead' }),
    );
    await done;
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.payload, { ok: false, error: { code: 'caller_unverified', failed: 'pid_dead' } });
  });

  test('the body is unwired into { id, callerLead } for the verifier', async () => {
    let seen = null;
    const { res, done } = callRoute(
      JSON.stringify({ id: ID, caller_lead: { harness: 'codex', pid: 7, cwd: '/y' } }),
      async (input) => { seen = input; return { ok: true, id: ID, harness: 'codex' }; },
    );
    await done;
    assert.deepEqual(seen, { id: ID, callerLead: { harness: 'codex', pid: 7, cwd: '/y' } });
    assert.equal(res.statusCode, 200);
  });

  test('a malformed JSON body is the only 400', async () => {
    const { res, done } = callRoute('{not json', async () => ({ ok: true }));
    await done;
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.payload, { ok: false, error: { code: 'invalid_json', message: 'request body is not valid JSON' } });
  });

  test('an empty body still verifies (id_invalid from the real verifier)', async () => {
    const { res, done } = callRoute(undefined, (input) => verifyExtCaller({}, input));
    await done;
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.payload, { ok: false, error: { code: 'caller_unverified', failed: 'id_invalid' } });
  });
});

describe('the auth row is loopback-only (no peerControl)', () => {
  const RULE = getHttpAuthRule('POST', '/api/landing/caller-verify');

  test('the row exists with the /api/hub-bridge/call tuple', () => {
    assert.ok(RULE, 'POST /api/landing/caller-verify has a rule row');
    assert.equal(RULE.scope, 'admin');
    assert.equal(RULE.mutation, true);
    assert.equal(RULE.stepUp, 'never');
    assert.equal(RULE.loopbackOnly, true);
    assert.equal(RULE.peerControl === true, false, 'a paired hub must never drive this box verdict');
  });

  test('a non-loopback caller is refused loopback_only; the loopback owner is allowed', () => {
    const device = {
      authenticated: true,
      isLoopback: false,
      scopes: new Set(['admin', 'read', 'respond', 'create', 'sync']),
      stepUpFresh: true,
      source: 'device-token',
    };
    const refused = authorize(device, RULE, { enforceStepUp: true });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'loopback_only');
    assert.equal(refused.status, 403);
    const owner = { authenticated: true, isLoopback: true, scopes: new Set(['admin', 'read']), stepUpFresh: true };
    assert.deepEqual(authorize(owner, RULE, { enforceStepUp: true }), { ok: true });
  });
});

// One constant source: `EXT_CALLER_ATTEST` ('ext-v1') and an `ext:(claude|codex)` id regex
// are DEFINED in exactly two files — lib/landing/ext-caller.js (the new home) and
// lib/session-create/external-lead.js (parseExternalLeadId, which predates this module).
describe('exactly one definition site for the ext-caller constants', () => {
  const ALLOWED = new Set([
    path.join(CTM, 'lib', 'landing', 'ext-caller.js'),
    path.join(CTM, 'lib', 'session-create', 'external-lead.js'),
  ]);
  // The literal vouch value, and the id-regex source as it is spelled in a regex literal.
  const VOUCH_LITERAL = /'ext-v1'/;
  const ID_REGEX_SOURCE = /ext:\(claude\|codex\)/;

  function walk(dir, out) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, out);
      else if (entry.isFile() && full.endsWith('.js')) out.push(full);
    }
    return out;
  }

  test('no other CTM source defines the vouch or an ext:(claude|codex) regex', () => {
    const offenders = [];
    let scanned = 0;
    for (const root of ['lib', 'bin', 'server']) {
      const dir = path.join(CTM, root);
      if (!fs.existsSync(dir)) continue;
      for (const file of walk(dir, [])) {
        scanned += 1;
        if (ALLOWED.has(file)) continue;
        const text = fs.readFileSync(file, 'utf8');
        if (VOUCH_LITERAL.test(text) || ID_REGEX_SOURCE.test(text)) offenders.push(path.relative(CTM, file));
      }
    }
    assert.ok(scanned > 100, `expected to scan the CTM tree, got ${scanned} files`);
    assert.deepEqual(offenders, [], 'a second definition of an ext-caller constant exists');
  });

  test('the allow-listed files still define what is guarded (the grep is not vacuous)', () => {
    for (const file of ALLOWED) {
      const text = fs.readFileSync(file, 'utf8');
      assert.ok(VOUCH_LITERAL.test(text) || ID_REGEX_SOURCE.test(text), `${file} defines no ext-caller constant`);
    }
  });
});
