'use strict';

//   * lib/setup-probe-coalesce.js — single-flight + short reuse window for the setup/probe GETs, so
//     identical requests run the child/probe/VACUUM once and every waiter is replayed the SAME
//     recorded response.
//   * the four route-table wirings (GET /api/setup/test-key, /api/setup/detect-key,
//     /api/setup/detect-claude-cli, /api/instance/migrate/export) — asserted against the REAL route
//     tables through the wrapper's `coalescedProbe` marker.
//   * the two rule rows: detect-key is plain admin (detect-key v2 — its body carries no
//     credential, only a placeholder + a mask / header names) and migrate/export needs a step-up
//     for a REMOTE caller (a full pack + optional DB snapshot).
//
// @test-inputs: ../lib/setup-probe-coalesce.js ../lib/api/setup.js ../lib/api/services.js ../lib/api-router.js ../lib/auth-rules/init/02.js ../lib/auth-rules/parts/01-rule.js

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { coalescedGet, normalizeQuery } = require('../lib/setup-probe-coalesce');
const { ALL_SCOPES, authorize, getHttpAuthRule } = require('../lib/auth-rules');

const JSON_HEADERS = { 'Content-Type': 'application/json' };

function fakeRes() {
  return {
    statusCode: undefined,
    headers: undefined,
    body: undefined,
    ended: false,
    writeHead(status, headers) { this.statusCode = status; this.headers = headers; return this; },
    end(body) { this.ended = true; if (body !== undefined) this.body = body; return this; },
  };
}

function urlFor(pathname, search = '') {
  return new URL(`http://localhost${pathname}${search}`);
}

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

// ------------------------------------------------------------------------------------------------
// The wrapper itself
// ------------------------------------------------------------------------------------------------
describe('setup probe coalescing', () => {
  it('runs once for N concurrent identical calls and replays one recorded response to every waiter', async () => {
    let runs = 0;
    const wrapped = coalescedGet('probe-a', async (req, res) => {
      runs += 1;
      await tick();
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ ok: true, run: runs }));
    });
    const responses = await Promise.all([0, 1, 2, 3].map(() => {
      const res = fakeRes();
      return wrapped({}, res, urlFor('/api/setup/test-key', '?provider=anthropic')).then(() => res);
    }));
    assert.equal(runs, 1, 'the handler must run exactly once for four concurrent identical calls');
    for (const res of responses) {
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.headers, JSON_HEADERS);
      assert.equal(res.body, '{"ok":true,"run":1}');
      assert.equal(res.ended, true);
    }
    assert.equal(new Set(responses.map((r) => r.body)).size, 1, 'every waiter gets the identical body');
  });

  it('reuses a settled response inside reuseMs and runs again after it (injected clock)', async () => {
    let runs = 0;
    let clock = 0;
    const wrapped = coalescedGet('probe-b', async (req, res) => {
      runs += 1;
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ run: runs }));
    }, { reuseMs: 3000, now: () => clock });

    const call = async () => { const res = fakeRes(); await wrapped({}, res, urlFor('/api/setup/test-key')); return res; };

    assert.equal((await call()).body, '{"run":1}');
    clock = 1000;
    assert.equal((await call()).body, '{"run":1}', 'inside the window the recorded response is replayed');
    assert.equal(runs, 1);

    clock = 3001;
    assert.equal((await call()).body, '{"run":2}', 'past the window the probe runs again');
    assert.equal(runs, 2);
  });

  it('reuseMs: 0 keeps only in-flight sharing — a call after settle runs again', async () => {
    let runs = 0;
    const wrapped = coalescedGet('probe-c', async (req, res) => {
      runs += 1;
      await tick();
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ run: runs }));
    }, { reuseMs: 0 });

    const first = fakeRes();
    const second = fakeRes();
    await Promise.all([
      wrapped({}, first, urlFor('/api/instance/migrate/export', '?include_db=1')),
      wrapped({}, second, urlFor('/api/instance/migrate/export', '?include_db=1')),
    ]);
    assert.equal(runs, 1, 'concurrent calls share one run');
    await wrapped({}, fakeRes(), urlFor('/api/instance/migrate/export', '?include_db=1'));
    assert.equal(runs, 2, 'with reuseMs 0 the next settled call is a fresh run');
  });

  it('keys by the normalized query: a different query is a different run, reordered params are the same', async () => {
    let runs = 0;
    const wrapped = coalescedGet('probe-d', async (req, res) => {
      runs += 1;
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ run: runs }));
    });
    await wrapped({}, fakeRes(), urlFor('/api/setup/detect-key', '?provider=openai'));
    assert.equal(runs, 1);
    await wrapped({}, fakeRes(), urlFor('/api/setup/detect-key', '?provider=zai'));
    assert.equal(runs, 2, 'a different provider is a different key');

    await wrapped({}, fakeRes(), urlFor('/api/setup/detect-key', '?a=1&b=2'));
    assert.equal(runs, 3);
    await wrapped({}, fakeRes(), urlFor('/api/setup/detect-key', '?b=2&a=1'));
    assert.equal(runs, 3, 'parameter order does not change the key');
    assert.equal(normalizeQuery('?b=2&a=1'), normalizeQuery('?a=1&b=2'));
    assert.equal(normalizeQuery('?b=2&a=1'), 'a=1&b=2');
  });

  it('replays probe_failed to every waiter on a synchronous throw and on a rejection, and never reuses it', async () => {
    const syncWrap = coalescedGet('probe-throw', () => { throw new Error('sync boom'); });
    const syncRes = fakeRes();
    await syncWrap({}, syncRes, urlFor('/api/setup/test-key'));
    assert.equal(syncRes.statusCode, 500);
    assert.equal(syncRes.body, JSON.stringify({ ok: false, error: 'probe_failed' }));

    let runs = 0;
    const asyncWrap = coalescedGet('probe-reject', async (req, res) => {
      runs += 1;
      await tick();
      throw new Error('async boom');
    });
    const a = fakeRes();
    const b = fakeRes();
    await Promise.all([
      asyncWrap({}, a, urlFor('/api/setup/test-key')),
      asyncWrap({}, b, urlFor('/api/setup/test-key')),
    ]);
    for (const res of [a, b]) {
      assert.equal(res.statusCode, 500, 'both waiters see the failure');
      assert.equal(res.body, JSON.stringify({ ok: false, error: 'probe_failed' }));
    }
    assert.equal(runs, 1);
    await asyncWrap({}, fakeRes(), urlFor('/api/setup/test-key'));
    assert.equal(runs, 2, 'a failed probe is not kept for reuse');
  });

  it('answers 504 probe_timeout for a handler that never ends and releases the key', async () => {
    let runs = 0;
    const wrapped = coalescedGet('probe-hang', () => {
      runs += 1;
      return new Promise(() => {}); // never resolves and never calls end()
    }, { deadlineMs: 20 });

    const res = fakeRes();
    await wrapped({}, res, urlFor('/api/setup/test-key'));
    assert.equal(res.statusCode, 504);
    assert.deepEqual(JSON.parse(res.body), { ok: false, error: 'probe_timeout' });
    assert.equal(runs, 1);

    await wrapped({}, fakeRes(), urlFor('/api/setup/test-key'));
    assert.equal(runs, 2, 'the timed-out key is cleared, so the next call runs again');
  });

  it('uses a caller-supplied keyOf override when given', async () => {
    let runs = 0;
    const wrapped = coalescedGet('probe-key', async (req, res) => {
      runs += 1;
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ run: runs }));
    }, { keyOf: () => 'one-fixed-key' });
    await wrapped({}, fakeRes(), urlFor('/api/setup/test-key', '?provider=openai'));
    await wrapped({}, fakeRes(), urlFor('/api/setup/test-key', '?provider=zai'));
    assert.equal(runs, 1, 'one override key means one run regardless of the query');
  });
});

// ------------------------------------------------------------------------------------------------
// The real route tables — the wiring, not a copy of it. lib/api-router.js is stubbed in require.cache
// for the two module loads below (the pattern of tests/landing-owner-merge-route.test.js), so the
// file stays in the unit tier and neither the stub nor a second router instance survives this block.
// The two requires are LITERAL on purpose: tools/dynamic-require-lint.js counts a computed require
// against a zero-site baseline, so this file must not add one.
// ------------------------------------------------------------------------------------------------
const capturedByGroup = new Map();
const apiModules = (() => {
  const Module = require('node:module');
  const routerPath = require.resolve('../lib/api-router');
  const savedRouter = require.cache[routerPath];
  const stub = new Module(routerPath, null);
  stub.filename = routerPath;
  stub.loaded = true;
  stub.exports = {
    registerApiRoutes: (group, routes) => { capturedByGroup.set(group, routes.map((route) => ({ group, ...route }))); },
  };
  require.cache[routerPath] = stub;
  try {
    return { setup: require('../lib/api/setup'), services: require('../lib/api/services') };
  } finally {
    if (savedRouter) require.cache[routerPath] = savedRouter; else delete require.cache[routerPath];
  }
})();

const registeredGroups = new Set();
function routesFor(group) {
  if (!registeredGroups.has(group)) {
    apiModules[group].register();
    registeredGroups.add(group);
  }
  return { routes: capturedByGroup.get(group) || [], api: apiModules[group] };
}

describe('setup probe routes are wired through the coalescer', () => {
  it('the three setup probe GETs and the migration export are wrapped, and nothing else moved', () => {
    const setup = routesFor('setup');
    const setupRoutes = new Map(setup.routes.filter((route) => route.method === 'GET').map((route) => [route.path, route]));
    for (const [path, probeName] of [
      ['/api/setup/test-key', 'setup-test-key'],
      ['/api/setup/detect-key', 'setup-detect-key'],
      ['/api/setup/detect-claude-cli', 'setup-detect-claude-cli'],
    ]) {
      const route = setupRoutes.get(path);
      assert.ok(route, `GET ${path} is still registered`);
      assert.equal(typeof route.handler, 'function', `GET ${path} has a handler`);
      assert.equal(route.handler.coalescedProbe, probeName, `GET ${path} is wrapped by coalescedGet(${probeName})`);
    }
    // The sibling CLI detects that do NOT spawn on every request keep their plain handler.
    assert.equal(setupRoutes.get('/api/setup/detect-codex-cli').handler.coalescedProbe, undefined);
    assert.equal(setupRoutes.get('/api/setup/detect-gemini-cli').handler.coalescedProbe, undefined);

    const services = routesFor('services');
    const exportRoute = services.routes.find((route) => route.path === '/api/instance/migrate/export');
    assert.ok(exportRoute, 'GET /api/instance/migrate/export is still registered');
    assert.equal(exportRoute.handler.coalescedProbe, 'instance-migrate-export');
    assert.equal(exportRoute.handler.coalesceOptions.reuseMs, 0, 'the export keeps in-flight sharing only');
  });

  it('the registered export handler runs one VACUUM for two concurrent include_db calls', async () => {
    let runs = 0;
    const services = routesFor('services');
    services.api.configure({
      apiInstanceMigrateExport: async (req, res) => {
        runs += 1;
        await tick();
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ ok: true, pack: runs }));
      },
    });
    const exportRoute = services.routes.find((route) => route.path === '/api/instance/migrate/export');
    assert.ok(exportRoute);
    const first = fakeRes();
    const second = fakeRes();
    await Promise.all([
      exportRoute.handler({ url: '/api/instance/migrate/export?include_db=1&max_snapshot_bytes=10' }, first,
        urlFor('/api/instance/migrate/export', '?include_db=1&max_snapshot_bytes=10')),
      // Same parameters, different order: one key, one run.
      exportRoute.handler({ url: '/api/instance/migrate/export?max_snapshot_bytes=10&include_db=1' }, second,
        urlFor('/api/instance/migrate/export', '?max_snapshot_bytes=10&include_db=1')),
    ]);
    assert.equal(runs, 1, 'the concurrent exports share one run');
    assert.equal(first.body, '{"ok":true,"pack":1}');
    assert.equal(second.body, '{"ok":true,"pack":1}');
  });
});

// ------------------------------------------------------------------------------------------------
// The rule rows. detect-key no longer hands out credentials (detect-key v2: a placeholder + a
// mask / header NAMES only), so it is plain admin — the same class as Memda's masked
// /api/models/detect-keys — and the loopbackOnly stopgap is gone. migrate/export is a full pack,
// so a REMOTE caller must step up.
// ------------------------------------------------------------------------------------------------
describe('setup probe auth rows', () => {
  const loopback = { authenticated: true, isLoopback: true, scopes: new Set(ALL_SCOPES), stepUpFresh: true, source: 'loopback' };
  const remoteAdmin = { authenticated: true, isLoopback: false, scopes: new Set(['admin']), stepUpFresh: false, source: 'device-token' };
  const remoteRead = { authenticated: true, isLoopback: false, scopes: new Set(['read']), stepUpFresh: false, source: 'device-token' };

  it('GET /api/setup/detect-key resolves to its own admin row, NOT loopback-only (ahead of the detect-* regex)', () => {
    const rule = getHttpAuthRule('GET', '/api/setup/detect-key');
    assert.ok(rule, 'detect-key has a rule row');
    assert.equal(rule.exact, true, 'the exact row must win over the detect-[^/]+ regex');
    assert.equal(rule.path, '/api/setup/detect-key');
    assert.equal(rule.scope, 'admin');
    assert.equal(rule.stepUp, 'never');
    // Nothing secret leaves the route any more, so a remote admin is admitted and only the scope
    // gate applies (a remote read-only caller is refused).
    assert.ok(!rule.loopbackOnly, 'the loopbackOnly stopgap is gone');
    assert.deepEqual(authorize(remoteAdmin, rule, { enforceStepUp: true }), { ok: true });
    assert.deepEqual(authorize(loopback, rule, { enforceStepUp: true }), { ok: true });
    assert.deepEqual(authorize(remoteRead, rule, { enforceStepUp: true }),
      { ok: false, status: 403, code: 'insufficient_scope' });
  });

  it('GET /api/setup/test-key still resolves to the read row (the widening did not leak)', () => {
    const rule = getHttpAuthRule('GET', '/api/setup/test-key');
    assert.equal(rule.scope, 'read');
    assert.ok(!rule.loopbackOnly, 'the read row is not loopback-gated');
    assert.equal(rule.exact, false, 'still the shared /api/setup/* GET regex');
  });

  it('GET /api/instance/migrate/export admits a remote admin with no step-up (step-up retired 12-01)', () => {
    const rule = getHttpAuthRule('GET', '/api/instance/migrate/export');
    assert.ok(rule);
    assert.equal(rule.scope, 'admin');
    assert.equal(rule.mutation, false);
    // The positional tuple is unchanged (the route ledger keeps its shape); only ENFORCEMENT was retired.
    assert.equal(rule.stepUp, 'remote');
    assert.deepEqual(authorize({ ...remoteAdmin, stepUpFresh: true }, rule, { enforceStepUp: true }), { ok: true });
    assert.deepEqual(authorize(remoteAdmin, rule, { enforceStepUp: true }), { ok: true },
      'a scoped remote admin is admitted with no passkey ceremony');
    assert.deepEqual(authorize(loopback, rule, { enforceStepUp: true }), { ok: true });
  });
});
