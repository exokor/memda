'use strict';

// This file is the
// integration tier — a REAL in-process fake NanoMDM HTTP server on an ephemeral 127.0.0.1 port, plus
// the IT-admin download route driven through the real api-router. No test here contacts a real NanoMDM,
// a real Mac, or ports 3456/3457 (the server is closed in `finally`).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createMdmPppcSync, MDM_CONFIG_REL } = require('../lib/mdm-pppc-sync');
const { buildPppcProfile, machineSlug } = require('@memda/shared/macos-pppc-profile');
const { _setProbeSelfInstanceIdForTests } = require('../lib/peer-sign');
const { dispatchApi } = require('../lib/api-router');
const mdmPppcApi = require('../lib/api/mdm-pppc');

// The api-router's route table is process-global and `register()` is idempotent per MODULE (the router
// throws on a duplicate exact registration), so the module is registered ONCE for this whole file.
// `_resetForTests()` clears `_deps` but never the router, so a per-test `register()` would throw —
// each route test only re-`configure()`s.
_setProbeSelfInstanceIdForTests(() => SELF);
mdmPppcApi.register();

const SELF = 'ctm-hub.local-3456';
const DESIGNATED = 'identifier "com.example.Memda" and anchor apple generic and certificate leaf[subject.OU] = "ABC123"';
const CLIENT_ID = 'com.example.Memda';
const MACHINES = ['studio-1', 'studio-2', 'studio-3'];
const UDIDS = { 'studio-1': 'UDID-1', 'studio-2': 'UDID-2', 'studio-3': 'UDID-3' };

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mdm-pppc-int-'));
}

function askFor(machine, { rowIds = ['fda'], fingerprint = 'fp1', pppc = 'eligible', rowRef = {} } = {}) {
  return rowIds.map((rowId) => ({
    id: `permission:${rowId}:${fingerprint}`,
    kind: 'permission',
    machine,
    machineName: machine,
    ref: {
      rowId,
      status: 'denied',
      identityKind: 'bundle',
      identityPath: '',
      clientId: CLIENT_ID,
      fingerprint,
      designatedRequirement: DESIGNATED,
      tier: 1,
      hardwareUuid: UDIDS[machine],
      mdmEnrolled: false,
      pppc,
      ...rowRef,
    },
  }));
}

/** A real HTTP server that behaves like the NanoMDM raw-command endpoints. */
function startFakeNanomdm({ failUdids = new Set() } = {}) {
  const enqueues = [];
  const pushes = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const m = /^\/v1\/(enqueue|push)\/(.+)$/.exec(req.url);
      if (!m || req.method !== 'PUT') {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('not found');
        return;
      }
      const udid = decodeURIComponent(m[2]);
      if (m[1] === 'enqueue') {
        const data = /<key>Payload<\/key>\s*<data>([\s\S]*?)<\/data>/.exec(body);
        enqueues.push({ udid, auth: req.headers.authorization, contentType: req.headers['content-type'], body, xml: data ? Buffer.from(data[1].trim(), 'base64').toString('utf8') : '' });
        if (failUdids.has(udid)) {
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end('boom');
          return;
        }
      } else {
        pushes.push({ udid, auth: req.headers.authorization });
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        base: `http://127.0.0.1:${server.address().port}`,
        enqueues,
        pushes,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

function writeConfig(dir, apiUrl, key = 'test-key') {
  const keyFile = path.join(dir, 'api.key');
  fs.writeFileSync(keyFile, `${key}\n`, 'utf8');
  fs.mkdirSync(path.join(dir, 'mdm'), { recursive: true });
  fs.writeFileSync(path.join(dir, MDM_CONFIG_REL), JSON.stringify({ apiUrl, apiKeyFile: keyFile }), 'utf8');
}

test('meta: 1000 ticks over 3 flapping machines enqueue each distinct (udid, sha) exactly once', async () => {
  const nano = await startFakeNanomdm();
  try {
    const dir = tempDir();
    writeConfig(dir, nano.base);
    // Every ODD tick each machine has no asks; every EVEN tick it asks for fda, and studio-2 also for
    // calendars — so its profile sha changes once and then holds. A machine with no ask contributes
    // nothing (its persisted rows are only ever UNIONed into a group that exists).
    let tickNo = 0;
    const sync = createMdmPppcSync({
      dataDir: dir,
      readMergedAsks: () => {
        tickNo += 1;
        if (tickNo % 2 === 1) return { asks: [] };
        const asks = [];
        for (const machine of MACHINES) {
          asks.push(...askFor(machine, { rowIds: machine === 'studio-2' && tickNo % 4 === 0 ? ['fda', 'calendars'] : ['fda'] }));
        }
        return { asks };
      },
      fetchImpl: fetch,
      report: () => {},
    });
    for (let i = 0; i < 1000; i += 1) await sync.tick();

    const seen = new Set();
    for (const e of nano.enqueues) {
      const key = `${e.udid}\u0000${e.xml}`;
      assert.ok(!seen.has(key), `a duplicate enqueue for ${key}`);
      seen.add(key);
    }
    assert.equal(nano.enqueues.length, seen.size, 'enqueue count must equal the number of distinct (udid, sha) pairs');

    // Each enqueue is an InstallProfile command with Basic auth, followed by exactly one push.
    for (const e of nano.enqueues) {
      assert.match(e.body, /<key>RequestType<\/key>\s*<string>InstallProfile<\/string>/);
      assert.equal(e.contentType, 'application/xml');
      assert.equal(e.auth, `Basic ${Buffer.from('nanomdm:test-key').toString('base64')}`);
    }
    assert.equal(nano.pushes.length, nano.enqueues.length, 'one push per successful enqueue');
    // The number of distinct shas is small and stable — a flapping ask never rebuilds a second time.
    assert.ok(seen.size <= MACHINES.length * 2, `expected a handful of enqueues, saw ${seen.size}`);
  } finally {
    await nano.close();
  }
});

test('meta: a 500 is reported once per (udid, sha) and retried on a later tick', async () => {
  const nano = await startFakeNanomdm({ failUdids: new Set(['UDID-2']) });
  try {
    const dir = tempDir();
    writeConfig(dir, nano.base);
    const reports = [];
    const sync = createMdmPppcSync({
      dataDir: dir,
      readMergedAsks: () => ({ asks: MACHINES.flatMap((m) => askFor(m)) }),
      fetchImpl: fetch,
      report: (event, detail) => reports.push({ event, ...detail }),
    });
    for (let i = 0; i < 10; i += 1) await sync.tick();
    const failures = reports.filter((r) => r.event === 'mdm_pppc_enqueue_failed');
    assert.equal(failures.length, 1, 'exactly one report for the one failing (udid, sha)');
    assert.equal(failures[0].machine, 'studio-2');
    assert.equal(failures[0].status, 500);
    // It was RETRIED on the later ticks (not abandoned): much more than one attempt.
    assert.ok(nano.enqueues.filter((e) => e.udid === 'UDID-2').length >= 5, 'the failing machine was retried');
    // The healthy machines each enqueued exactly once and pushed.
    assert.equal(nano.enqueues.filter((e) => e.udid === 'UDID-1').length, 1);
    assert.equal(nano.enqueues.filter((e) => e.udid === 'UDID-3').length, 1);
    assert.equal(nano.pushes.length, 2);
  } finally {
    await nano.close();
  }
});

// ---------------------------------------------------------------------------------------------
// The IT-admin download route, driven through the REAL router and the REAL owner predicate
// ---------------------------------------------------------------------------------------------

function fakeRes() {
  const res = { status: 0, headers: null, body: '' };
  res.writeHead = (status, headers) => { res.status = status; res.headers = headers || null; return res; };
  res.end = (body) => { res.body = body === undefined ? '' : String(body); return res; };
  return res;
}

function ownerReq(query) {
  return {
    method: 'GET',
    url: `/api/mdm/pppc/profile?${query}`,
    headers: { 'x-ctm-owner-assert': 'owner-session' },
    ctmAuth: { authenticated: true, isLoopback: false, source: 'machine-pool', proven: true, provenInstanceId: SELF },
  };
}

async function dispatch(machine, fingerprint, req) {
  const res = fakeRes();
  const url = new URL(`http://localhost/api/mdm/pppc/profile?machine=${encodeURIComponent(machine)}&fingerprint=${encodeURIComponent(fingerprint)}`);
  const matched = await dispatchApi(req || ownerReq(`machine=${encodeURIComponent(machine)}&fingerprint=${fingerprint}`), res, url);
  return { matched, res };
}

test('route 200 with the XML and the download headers; 409 / 404 / 403', async () => {
  const asks = [...askFor('studio-1', { rowIds: ['fda'] })];
  mdmPppcApi.configure({ readMergedAsks: () => ({ asks }) });

  // 200 — headers + body equal to the builder's own XML for that ask.
  const ok = await dispatch('studio-1', 'fp1');
  assert.equal(ok.matched, true, 'the route is registered in the router');
  assert.equal(ok.res.status, 200);
  assert.equal(ok.res.headers['Content-Type'], 'application/x-apple-aspen-config');
  assert.equal(ok.res.headers['Content-Disposition'], `attachment; filename="memda-privacy-${machineSlug('studio-1')}.mobileconfig"`);
  const built = buildPppcProfile({ identity: { kind: 'bundle', clientId: CLIENT_ID, path: '', tier: 1, designatedRequirement: DESIGNATED }, rowIds: ['fda'], machineSlug: machineSlug('studio-1') });
  assert.equal(built.ok, true);
  assert.equal(ok.res.body, built.xml);

  // 409 — a tier-3 (ad-hoc) identity cannot be targeted; the producer says so in `ref.pppc`.
  asks.length = 0;
  asks.push(...askFor('studio-1', { rowIds: ['fda'], rowRef: { pppc: 'identity_unstable', tier: 3 } }));
  const unstable = await dispatch('studio-1', 'fp1');
  assert.equal(unstable.res.status, 409);
  assert.deepEqual(JSON.parse(unstable.res.body), { ok: false, error: 'identity_unstable' });

  // 404 — no ask at all for that machine + fingerprint.
  const missing = await dispatch('studio-1', 'nope');
  assert.equal(missing.res.status, 404);
  assert.deepEqual(JSON.parse(missing.res.body), { ok: false, error: 'ask_not_found' });

  // 400 — the two query params are both required (an OWNER caller: the owner gate runs before validation).
  const noParams = fakeRes();
  await dispatchApi({ ...ownerReq(''), url: '/api/mdm/pppc/profile' }, noParams, new URL('http://localhost/api/mdm/pppc/profile'));
  assert.equal(noParams.status, 400);

  // 403 — an unauthenticated caller, and a loopback caller with no credential, are both refused by the
  // handler's own owner gate (NEVER loopbackOnly, so the hub UI on another machine still works).
  for (const bad of [{ method: 'GET', url: '/x', headers: {}, ctmAuth: null }, { method: 'GET', url: '/x', headers: {}, ctmAuth: { authenticated: true, isLoopback: true, source: 'loopback' } }]) {
    const refused = await dispatch('studio-1', 'fp1', bad);
    assert.equal(refused.res.status, 403);
    assert.equal(JSON.parse(refused.res.body).error, 'owner_required');
  }
});

test('route: the auth rule is a read row, never loopbackOnly, with no peerControl', () => {
  const { getHttpAuthRule } = require('../lib/auth-rules');
  const rule = getHttpAuthRule('GET', '/api/mdm/pppc/profile');
  assert.ok(rule, 'an explicit row exists — a missing row is the wall (403 auth_rule_missing)');
  assert.equal(rule.scope, 'read');
  assert.equal(rule.mutation, false);
  assert.equal(rule.stepUp, 'never');
  assert.equal(rule.loopbackOnly, undefined, 'the hub UI downloads this from another machine');
  assert.equal(rule.peerControl, undefined);
});

// ---------------------------------------------------------------------------------------------
// The "Grant
// automatically" push route, through the REAL router, a REAL fake NanoMDM server and a REAL sync.
// ---------------------------------------------------------------------------------------------

/** A minimal req for the POST route: dispatchApi drives the handler, then `emit()` feeds the body. */
function pushReq(body, over = {}) {
  const listeners = {};
  const req = {
    method: 'POST',
    url: '/api/mdm/pppc/push',
    headers: { 'x-ctm-owner-assert': 'owner-session' },
    ctmAuth: { authenticated: true, isLoopback: false, source: 'machine-pool', proven: true, provenInstanceId: SELF },
    on(type, fn) { (listeners[type] = listeners[type] || []).push(fn); return req; },
    destroy() {},
    emitBody() {
      const raw = body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
      for (const fn of listeners.data || []) fn(Buffer.from(raw, 'utf8'));
      for (const fn of listeners.end || []) fn();
    },
    ...over,
  };
  return req;
}

async function dispatchPush(req) {
  const res = fakeRes();
  const pending = dispatchApi(req, res, new URL('http://localhost/api/mdm/pppc/push'));
  req.emitBody();
  const matched = await pending;
  return { matched, res };
}

test('route POST /api/mdm/pppc/push forces a re-enqueue, 403s a non-owner, 409s managed_elsewhere', async (t) => {
  const nano = await startFakeNanomdm();
  t.after(() => nano.close());
  const dir = tempDir();
  writeConfig(dir, nano.base);
  const asks = [...askFor('studio-1', { rowIds: ['fda'], fingerprint: 'fp1' })];
  const sync = createMdmPppcSync({ dataDir: dir, readMergedAsks: () => ({ asks }), fetchImpl: fetch, report: () => {} });

  mdmPppcApi.configure({ readMergedAsks: () => ({ asks }), pushNow: (machine, fingerprint) => sync.pushNow(machine, fingerprint) });

  // 200 — the first push enqueues the profile and pushes it.
  const first = await dispatchPush(pushReq({ machine: 'studio-1', fingerprint: 'fp1' }));
  assert.equal(first.matched, true, 'the route is registered in the router');
  assert.equal(first.res.status, 200);
  assert.deepEqual(JSON.parse(first.res.body), { ok: true, state: 'sent' });
  assert.equal(nano.enqueues.length, 1);
  assert.equal(nano.pushes.length, 1);

  // The owner's click re-sends the SAME content: tick() would skip `unchanged`, the push must not.
  const second = await dispatchPush(pushReq({ machine: 'studio-1', fingerprint: 'fp1' }));
  assert.equal(second.res.status, 200);
  assert.equal(nano.enqueues.length, 2, 'forced re-enqueue even though the sha is unchanged');

  // 404 — no ask matches that machine + fingerprint.
  const missing = await dispatchPush(pushReq({ machine: 'studio-1', fingerprint: 'nope' }));
  assert.equal(missing.res.status, 404);
  assert.deepEqual(JSON.parse(missing.res.body), { ok: false, state: 'no_ask' });

  // 400 — a body that names neither machine nor fingerprint never reaches the sync.
  const noFp = await dispatchPush(pushReq({ machine: 'studio-1' }));
  assert.equal(noFp.res.status, 400);
  assert.equal(JSON.parse(noFp.res.body).state, 'bad_request');

  // 403 — an unauthenticated caller and a bare-loopback caller are both refused by the handler gate.
  for (const bad of [{ ctmAuth: null }, { ctmAuth: { authenticated: true, isLoopback: true, source: 'loopback' } }]) {
    const refused = await dispatchPush(pushReq({ machine: 'studio-1', fingerprint: 'fp1' }, bad));
    assert.equal(refused.res.status, 403);
    assert.equal(JSON.parse(refused.res.body).error, 'owner_required');
  }
  assert.equal(nano.enqueues.length, 2, 'a refused push contacted NanoMDM zero times');

  // 409 — mdmEnrolled true with no udid of ours says another org manages this Mac. A FRESH data dir
  // (no prior sentSha) is what makes the machine "not ours".
  const dirElsewhere = tempDir();
  writeConfig(dirElsewhere, nano.base);
  const elsewhereAsks = [...askFor('studio-1', { rowIds: ['fda'], fingerprint: 'fp1', rowRef: { mdmEnrolled: true } })];
  const elsewhereSync = createMdmPppcSync({ dataDir: dirElsewhere, readMergedAsks: () => ({ asks: elsewhereAsks }), fetchImpl: fetch, report: () => {} });
  mdmPppcApi.configure({ readMergedAsks: () => ({ asks: elsewhereAsks }), pushNow: (machine, fingerprint) => elsewhereSync.pushNow(machine, fingerprint) });
  const elsewhere = await dispatchPush(pushReq({ machine: 'studio-1', fingerprint: 'fp1' }));
  assert.equal(elsewhere.res.status, 409);
  assert.deepEqual(JSON.parse(elsewhere.res.body), { ok: false, state: 'managed_elsewhere' });
  assert.equal(nano.enqueues.length, 2, 'a managed_elsewhere push contacts NanoMDM zero times');

  // 409 — the sync's other skip reasons are forwarded verbatim, never flattened into a 200.
  {
    const skipAsks = [...askFor('studio-1', { rowIds: ['fda'], fingerprint: 'fp1', rowRef: { hardwareUuid: '' } })];
    mdmPppcApi.configure({
      readMergedAsks: () => ({ asks: skipAsks }),
      pushNow: (machine, fingerprint) => createMdmPppcSync({ dataDir: dirElsewhere, readMergedAsks: () => ({ asks: skipAsks }), fetchImpl: fetch, report: () => {} }).pushNow(machine, fingerprint),
    });
    const skipped = await dispatchPush(pushReq({ machine: 'studio-1', fingerprint: 'fp1' }));
    assert.equal(skipped.res.status, 409, 'no_udid is a 4xx, never a success');
    assert.equal(JSON.parse(skipped.res.body).state, 'no_udid');
  }
  // …and a NON-eligible ask is never grouped at all (`_groupAsks` requires ref.pppc === 'eligible'),
  // so the route answers 404 no_ask — `identity_unstable` can only reach the card, never this route.
  {
    const unstableAsks = [...askFor('studio-1', { rowIds: ['fda'], fingerprint: 'fp1', rowRef: { pppc: 'identity_unstable', tier: 3 } })];
    mdmPppcApi.configure({ readMergedAsks: () => ({ asks: unstableAsks }), pushNow: (machine, fingerprint) => createMdmPppcSync({ dataDir: dirElsewhere, readMergedAsks: () => ({ asks: unstableAsks }), fetchImpl: fetch, report: () => {} }).pushNow(machine, fingerprint) });
    const notEligible = await dispatchPush(pushReq({ machine: 'studio-1', fingerprint: 'fp1' }));
    assert.equal(notEligible.res.status, 404);
    assert.equal(JSON.parse(notEligible.res.body).state, 'no_ask');
  }
  assert.equal(nano.enqueues.length, 2, 'a skipped push contacts NanoMDM zero times');

  // 413 — an over-large body is refused before any parse, and 400 for malformed JSON.
  const huge = await dispatchPush(pushReq(JSON.stringify({ machine: 'x', pad: 'y'.repeat(17 * 1024) })));
  assert.equal(huge.res.status, 413);
  assert.equal(JSON.parse(huge.res.body).error, 'request_body_too_large');
  const malformed = await dispatchPush(pushReq('{not json'));
  assert.equal(malformed.res.status, 400);
  assert.equal(JSON.parse(malformed.res.body).error, 'invalid_json_body');

  // 503 — a hub whose sync job was never wired says so instead of pretending to push.
  mdmPppcApi.configure({ readMergedAsks: () => ({ asks: [] }), pushNow: null });
  const unwired = await dispatchPush(pushReq({ machine: 'studio-1', fingerprint: 'fp1' }));
  assert.equal(unwired.res.status, 503);
  assert.equal(JSON.parse(unwired.res.body).error, 'mdm_unavailable');
});

test('route: the push auth rule mirrors the decide tuple (scope respond, mutation true, step-up remote)', () => {
  const { getHttpAuthRule } = require('../lib/auth-rules');
  const push = getHttpAuthRule('POST', '/api/mdm/pppc/push');
  const decide = getHttpAuthRule('POST', '/api/owner-asks/decide');
  assert.ok(push, 'an explicit row exists — a missing row is the wall (403 auth_rule_missing)');
  assert.equal(push.scope, decide.scope);
  assert.equal(push.mutation, decide.mutation);
  assert.equal(push.stepUp, decide.stepUp);
  assert.equal(push.mutation, true, 'a writer must be recorded as a mutation (mutation census)');
  assert.equal(push.loopbackOnly, undefined);
  assert.equal(push.peerControl, undefined, 'the hub pushes to NanoMDM itself, so there is no peer leg');
});
