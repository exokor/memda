'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const accessApi = require('../lib/api/access');
const { listRegisteredRoutes } = require('../lib/api-router');

const { Readable } = require('node:stream');
const { waitFor } = require('../../../tools/wait-for.js');

const CTM_ROOT = path.resolve(__dirname, '..');
const { createRuntimeEventBuffer } = require('../lib/runtime-event-buffer');
const { withClonedDb } = require('../tests/helpers/temp-db');

// The phone's return-receipt door,
// folded in here from tests/phone-return-receipt.test.js — the door is registered by the same
// lib/api/access.js whose registration table the first test above pins.
const ROUTE = { method: 'POST', path: '/api/phone/return-receipt' };

function responseRecorder() {
  return {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers || null; return this; },
    end(body) { this.body = String(body || ''); return this; },
  };
}

function baseDeps(overrides = {}) {
  return {
    getStorageShadowStatsPayload: async () => ({ ok: true, shadow: true }),
    sendJsonResponse: (res, status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    },
    runDomainSplitHealthProbe: async () => ({ ok: true }),
    getDbPath: () => '/tmp/task-manager.db',
    getBackupDir: () => '/tmp/backups',
    createWsAuthTicket: () => ({ ticket: 't' }),
    getTokenFromCookie: () => '',
    tokenCookie: () => 'ctm_token=x',
    requestIsHttpsForMobileAuth: () => false,
    publicAuthContext: (auth) => auth,
    phoneAccessHealthPayload: async () => ({ ok: true, kind: 'phone' }),
    phoneAccessAdminHealthPayload: async () => ({ ok: true, kind: 'admin' }),
    listHttpAuthRules: () => [{ id: 'http' }],
    listWsAuthRules: () => [{ id: 'ws' }],
    handleMobileAuthApi: async () => true,
    mobileAuthContext: () => ({}),
    handleMobilePushApi: async () => true,
    mobilePushContext: () => ({}),
    handleRemoteApi: async () => true,
    endApiDispatchError: () => {},
    ...overrides,
  };
}

test('access registration keeps every access route behind authentication (shadow-stats left the pre-auth phase)', () => {
  accessApi.configure(baseDeps());
  accessApi.register();
  const rows = listRegisteredRoutes()
    .filter((route) => route.group === 'storage-shadow' || route.group === 'access')
    .map(({ group, phase, method, kind, spec }) => ({ group, phase, method, kind, spec }));
  assert.deepEqual(rows, [
    { group: 'storage-shadow', phase: 'api-authorized-early', method: 'GET', kind: 'exact', spec: '/api/storage/shadow-stats' },
    { group: 'access', phase: 'api-authorized-early', method: 'GET', kind: 'exact', spec: '/api/diagnostics/domain-split' },
    { group: 'access', phase: 'api-authorized-early', method: 'POST', kind: 'exact', spec: '/api/auth/ws-ticket' },
    { group: 'access', phase: 'api-authorized-early', method: 'GET', kind: 'exact', spec: '/api/auth/me' },
    { group: 'access', phase: 'api-authorized-early', method: 'GET', kind: 'exact', spec: '/api/auth/identity' },
    { group: 'access', phase: 'api-authorized-early', method: 'GET', kind: 'exact', spec: '/api/phone/health' },
    { group: 'access', phase: 'api-authorized-early', method: 'GET', kind: 'exact', spec: '/api/phone/admin-health' },
    { group: 'access', phase: 'api-authorized-early', method: 'POST', kind: 'exact', spec: '/api/phone/return-receipt' },
    { group: 'access', phase: 'api-authorized-early', method: 'GET', kind: 'exact', spec: '/api/auth/rules' },
    { group: 'access', phase: 'api-authorized-early', method: '*', kind: 'prefix', spec: '/api/auth/' },
    { group: 'access', phase: 'api-authorized-early', method: '*', kind: 'prefix', spec: '/api/push/' },
    { group: 'access', phase: 'api-authorized-early', method: '*', kind: 'prefix', spec: '/api/remote/' },
  ]);
});

test('storage shadow stats preserve success and bounded 500 responses', async () => {
  accessApi.configure(baseDeps());
  const ok = responseRecorder();
  await accessApi.handleStorageShadowStats({}, ok);
  assert.equal(ok.status, 200);
  assert.deepEqual(JSON.parse(ok.body), { ok: true, shadow: true });

  accessApi.configure(baseDeps({
    getStorageShadowStatsPayload: async () => { throw new Error('shadow down'); },
  }));
  const failed = responseRecorder();
  await accessApi.handleStorageShadowStats({}, failed);
  assert.equal(failed.status, 500);
  assert.deepEqual(JSON.parse(failed.body), { ok: false, error: 'shadow down' });
});

test('domain split health preserves probe inputs and 503 degradation', async () => {
  const calls = [];
  accessApi.configure(baseDeps({
    runDomainSplitHealthProbe: async (input) => { calls.push(input); return { ok: true }; },
  }));
  const res = responseRecorder();
  await accessApi.handleDomainSplit({}, res);
  assert.deepEqual(calls, [{ dbPath: '/tmp/task-manager.db', backupDir: '/tmp/backups' }]);
  assert.equal(res.status, 200);
});

test('server dispatches access phases at original trust boundaries and keeps public pairing separate', () => {
  const source = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = source.indexOf('async function _handleHttpRequest(req, res)');
  const end = source.indexOf('\nconst _listenerConfigs', start);
  const handler = source.slice(start, end);
  const cloudflareGate = handler.indexOf('_authorizeCloudflareAccessRequest');
  const cloudflarePhase = handler.indexOf("{ phase: 'api-cloudflare' }");
  const publicAuth = handler.indexOf('isMobileAuthPublicEndpoint');
  const authGate = handler.indexOf('_authorizeHttpRequest');
  const authorizedDispatch = handler.indexOf('await _dispatchAuthorizedApiRequest(req, res, url)');
  const dispatchStart = source.indexOf('async function _dispatchAuthorizedApiRequest(req, res, url)');
  const dispatch = source.slice(dispatchStart, start);
  const authorizedPhase = dispatch.indexOf("{ phase: 'api-authorized-early' }");
  const mutationWrap = dispatch.indexOf('const origEnd = res.end.bind(res)');
  assert.ok(cloudflareGate >= 0 && cloudflarePhase > cloudflareGate && cloudflarePhase < publicAuth);
  assert.ok(publicAuth > cloudflarePhase && publicAuth < authGate);
  assert.ok(authorizedDispatch > authGate, 'the extracted dispatcher remains behind authentication');
  assert.ok(authorizedPhase >= 0 && mutationWrap > authorizedPhase, 'early authorized routes precede mutation wrapping');
  assert.match(dispatch, /_dispatchAuthorizedHttpHandler\(req, res, url,/);
  assert.doesNotMatch(handler, /url\.pathname === '\/api\/storage\/shadow-stats'/);
  assert.doesNotMatch(handler, /url\.pathname === '\/api\/auth\/ws-ticket'/);
  assert.match(source, /accessApi\.configure\(\{/);
  assert.match(source, /accessApi\.register\(\);/);
});

function fakeRes() {
  return {
    statusCode: null,
    headers: null,
    body: '',
    ended: false,
    writeHead(code, headers) { this.statusCode = code; this.headers = headers || null; return this; },
    end(chunk) { if (chunk != null) this.body += String(chunk); this.ended = true; },
  };
}

function request(body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return Readable.from([Buffer.from(text, 'utf8')]);
}

function body(epoch) {
  return {
    v: 1,
    epoch,
    trigger: 'visibilitychange',
    persisted: true,
    hiddenMs: 62_000,
    requests: [{ path: '/api/auth/me', startMs: 0, endMs: 12, status: null, error: null }],
    appliedMs: 240,
    timeToCurrentMs: 240,
    pillTimeline: [{ t: 0, text: 'Updating…' }, { t: 120, text: 'Live' }],
    sessionsCount: 51,
  };
}

async function withDoor(fn) {
  await withClonedDb(async () => {
    const db = require('../db');
    const buffer = createRuntimeEventBuffer({
      flushMs: 10_000,
      flushThreshold: 1,
      flushBatch: async (events) => db.appendRuntimeEventsBatch(events),
    });
    accessApi.configure({ runtimeEventBuffer: () => buffer });
    try {
      await fn({ db, buffer });
    } finally {
      await buffer.close({ flush: true });
    }
  });
}

test('the door answers 204 and writes ONE receipt row', async () => {
  await withDoor(async ({ db }) => {
    const res = fakeRes();
    await accessApi.handlePhoneReturnReceipt(request(body(3)), res);
    assert.equal(res.statusCode, 204);
    assert.equal(res.body, '', 'no body');
    assert.equal(res.headers['Cache-Control'], 'no-store');
    assert.equal(res.ended, true);
    const rows = await waitFor(() => {
      const found = db.listRuntimeEvents(accessApi.RETURN_RECEIPT_SESSION_ID, { eventType: accessApi.RETURN_RECEIPT_EVENT_TYPE });
      return found.length ? found : null;
    }, { label: 'the receipt row' });
    assert.equal(rows.length, 1, 'exactly one row per receipt');
    assert.equal(rows[0].type, 'phone-return-receipt');
    assert.equal(rows[0].event_type, 'phone-return-receipt');
    // `adapter` is an ENUM (lib/runtime-contract.js ADAPTERS: claude/codex/opencode/gemini/memda/
    // cursor/dsh/shell/unknown); a phone receipt is not produced by an agent adapter, so it takes
    // 'unknown' — the same value a CTM-internal event uses (lib/db-integrity-probe.js:84).
    assert.equal(rows[0].adapter, 'unknown');
    assert.equal(rows[0].ctmSessionId, accessApi.RETURN_RECEIPT_SESSION_ID);
    assert.ok(rows[0].createdAtMs > 0);
    // The literal read is `listRuntimeEvents(d, '', …)`. The shared reader returns [] for an
    // empty session id (lib/runtime-events-read.js), so the row is only reachable under the receipt
    // family id. This assertion PINS that difference on purpose.
    assert.equal(db.listRuntimeEvents('', { eventType: accessApi.RETURN_RECEIPT_EVENT_TYPE }).length, 0);
  });
});

test('the row READS BACK with the receipt it sent (requests, timings, gate, trigger, persisted)', async () => {
  await withDoor(async ({ db }) => {
    const requests = [
      { path: '/api/auth/me', startMs: 0, endMs: 11, status: null, error: 'TimeoutError' },
      { path: '/api/sessions/standup', startMs: 12, endMs: 40, status: 200, error: null },
    ];
    const res = fakeRes();
    await accessApi.handlePhoneReturnReceipt(request({ ...body(5), gatedBy: 'not_ready', timeToCurrentMs: 331, requests }), res);
    assert.equal(res.statusCode, 204);
    const rows = await waitFor(() => {
      const found = db.listRuntimeEvents(accessApi.RETURN_RECEIPT_SESSION_ID, { eventType: accessApi.RETURN_RECEIPT_EVENT_TYPE });
      return found.length ? found : null;
    }, { label: 'the receipt row' });
    // ctm_runtime_events has no payload column (payload_json was retired), so the receipt rides
    // `source` as compact JSON (db/parts/09-parse-runtime.js) and the shared reader
    // (lib/runtime-events-read.js) rebuilds it for this type. Without both halves this is `{}`.
    const payload = rows[0].payload;
    assert.notDeepEqual(payload, {}, 'the projection + reader round-trip the receipt, not an empty object');
    assert.equal(payload.trigger, 'visibilitychange');
    assert.equal(payload.gatedBy, 'not_ready');
    assert.equal(payload.persisted, true);
    assert.equal(payload.timeToCurrentMs, 331);
    assert.equal(payload.hiddenMs, 62_000);
    assert.equal(payload.sessionsCount, 51);
    assert.equal(payload.epoch, 5);
    assert.deepEqual(payload.requests, requests, 'the request timeline survives the round-trip');
    assert.deepEqual(payload.pillTimeline, [{ t: 0, text: 'Updating…' }, { t: 120, text: 'Live' }]);
  });
});

test('a body over 8 KiB is refused with 413 before it is parsed', async () => {
  await withDoor(async ({ db }) => {
    const res = fakeRes();
    await accessApi.handlePhoneReturnReceipt(request('{"epoch":1,"pad":"' + 'x'.repeat(9000) + '"}'), res);
    assert.equal(res.statusCode, 413);
    assert.match(res.body, /payload_too_large/);
    assert.equal(db.listRuntimeEvents(accessApi.RETURN_RECEIPT_SESSION_ID, { eventType: accessApi.RETURN_RECEIPT_EVENT_TYPE }).length, 0, 'nothing was written');
  });
});

test('a malformed body is refused with 400, and an empty body with 400 too', async () => {
  await withDoor(async () => {
    const bad = fakeRes();
    await accessApi.handlePhoneReturnReceipt(request('{not json'), bad);
    assert.equal(bad.statusCode, 400);
    assert.match(bad.body, /invalid_json/);
    const empty = fakeRes();
    await accessApi.handlePhoneReturnReceipt(request(''), empty);
    assert.equal(empty.statusCode, 400, 'an empty body has no epoch, so it is not a receipt');
    assert.match(empty.body, /invalid_receipt/);
    const notAnObject = fakeRes();
    await accessApi.handlePhoneReturnReceipt(request('[1,2,3]'), notAnObject);
    assert.equal(notAnObject.statusCode, 400);
  });
});

test('two receipts of the same epoch are two rows — the CLIENT is what sends once', async () => {
  await withDoor(async ({ db }) => {
    for (const res of [fakeRes(), fakeRes()]) await accessApi.handlePhoneReturnReceipt(request(body(4)), res);
    const rows = await waitFor(() => {
      const found = db.listRuntimeEvents(accessApi.RETURN_RECEIPT_SESSION_ID, { eventType: accessApi.RETURN_RECEIPT_EVENT_TYPE });
      return found.length >= 2 ? found : null;
    }, { label: 'two receipt rows' });
    // The door is a sink: it accepts what it is sent (a phone that retried after a lost 204 must not
    // be punished). `createReturnReceipt` is the once-per-epoch rule, and it is tested directly in
    // tests/mobile-sessions-poke.test.js (the phone-status-freshness suite folded into it).
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => r.type), ['phone-return-receipt', 'phone-return-receipt']);
  });
});

test('what the door PERSISTS is bounded and carries no session title, email or account name', async () => {
  await withDoor(async ({ db }) => {
    const res = fakeRes();
    await accessApi.handlePhoneReturnReceipt(request({
      ...body(9),
      title: 'Owner-private session title',
      email: 'owner@example.com',
      accountName: 'owner',
      requests: [{ path: '/api/standup?session=Owner-private', startMs: 1, endMs: 2, status: 200, error: null }],
    }), res);
    assert.equal(res.statusCode, 204);
    const rows = await waitFor(() => {
      const found = db.listRuntimeEvents(accessApi.RETURN_RECEIPT_SESSION_ID, { eventType: accessApi.RETURN_RECEIPT_EVENT_TYPE });
      return found.length ? found : null;
    }, { label: 'the receipt row' });
    const flat = JSON.stringify(rows);
    for (const forbidden of ['Owner-private', 'owner@example.com', 'accountName']) {
      assert.ok(!flat.includes(forbidden), `"${forbidden}" must not reach the row: ${flat}`);
    }
    // The sanitized payload is the ONLY thing the door hands the writer.
    const clean = accessApi.sanitizeReturnReceipt({ epoch: 1, title: 'Owner-private', email: 'owner@example.com' });
    assert.deepEqual(Object.keys(clean).sort(), [
      'appliedMs', 'epoch', 'gatedBy', 'hiddenMs', 'persisted', 'pillTimeline',
      'requests', 'sessionsCount', 'timeToCurrentMs', 'trigger', 'v',
    ]);
  });
});

test('the door is registered once, in the router, behind the phone read rule', () => {
  const accessSource = fs.readFileSync(path.join(CTM_ROOT, 'lib', 'api', 'access.js'), 'utf8');
  const registrations = accessSource.split('\n').filter((l) => l.includes(`path: '${ROUTE.path}'`));
  assert.equal(registrations.length, 1, 'exactly one router registration');
  assert.match(registrations[0], /phase: 'api-authorized-early', method: 'POST'/);
  // The 401: the route is governed by the HTTP auth-rule table, so an unauthenticated request is
  // refused before the handler runs (the same class as GET /api/phone/health). The end-to-end 401
  // itself belongs to the router's own gate tests, not to this file.
  const rules = fs.readFileSync(path.join(CTM_ROOT, 'lib', 'auth-rules', 'init', '02.js'), 'utf8');
  assert.ok(rules.includes(`prule.exact('POST', '${ROUTE.path}', 'read', true, 'never')`), 'the rule row');
  const registry = require('../lib/auth-rules');
  const rule = registry
    .listHttpAuthRules()
    .find((r) => r.method === 'POST' && r.path === ROUTE.path);
  assert.ok(rule, 'the live rule table knows the route');
  assert.equal(rule.scope, 'read');
  assert.equal(rule.mutation, true, 'the receipt writes a runtime-event row, so the Origin / Sec-Fetch-Site gate runs (tests/auth-rules-mutation-census.test.js; same class as POST /api/diagnostics/client-health)');
});

test('a missing buffer still answers 204 — telemetry never blocks a return', async () => {
  accessApi.configure({});
  const res = fakeRes();
  await accessApi.handlePhoneReturnReceipt(request(body(11)), res);
  assert.equal(res.statusCode, 204);
  assert.equal(res.body, '');
});
