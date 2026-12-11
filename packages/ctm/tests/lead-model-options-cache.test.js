'use strict';

// @test-inputs: ../lib/server-api-model-bridge-wiring.js ../lib/api/models.js ../lib/lead-default-model.js ../lib/migrations/v80-session-lead-model-ctm-default.js ../lib/migrations/v54-session-lead-model.js ../db/parts/05-migrate-to.js

// the lead-options cache (lib/lead-model-options.js) is invalidated when Memda POSTs
// /api/internal/model-registry/changed, and a failed catalog walk serves the last good
// rows (catalog_stale) instead of the alias-only error shape.
//
// The session-free twin `getForAgent`, the
// two owner-default routes through the REAL lib/api/models.js, and the pin-source
// migration.

const assert = require('node:assert/strict');
const { test, after } = require('node:test');

const { createLeadModelOptions } = require('../lib/lead-model-options');

// Same fixture shape as tests/claude-model-truth.test.js's CATALOG (trimmed to the rows these
// cases need). Readers are injected so no test ever touches the real home directory.
const CATALOG = [
  { model_id: 'claude-sonnet-5-5', display_name: 'Sonnet 5.5', provider_type: 'anthropic', enabled: 1, selectable: true, coding_capable: true },
  { model_id: '@anthropic/claude-opus-5@latest', display_name: 'Opus 5', provider_type: 'anthropic', enabled: 1, selectable: true },
  { model_id: 'glm-5.3', display_name: 'GLM 5.3', provider_type: 'zai', enabled: 1 },
];

const SESSIONS = {
  s1: { type: 'pty', agent: 'claude' },
  c1: { type: 'pty', agent: 'codex' },
};

function harness(over = {}) {
  const calls = { catalog: 0, codex: 0 };
  let clock = 1_000;
  const svc = createLeadModelOptions({
    getSessionInfo: (id) => SESSIONS[id] || null,
    loadCatalog: () => {
      calls.catalog += 1;
      if (over.catalogError) return Promise.reject(new Error(over.catalogError));
      return Promise.resolve(over.catalog || CATALOG);
    },
    listCodexModels: () => {
      calls.codex += 1;
      return Promise.resolve(over.codexResult || { state: 'listed', models: [
        { model: 'gpt-5.6-terra', displayName: 'GPT 5.6 Terra', description: 'fast', isDefault: true },
      ] });
    },
    readClaudeSettings: () => null,
    readCodexConfigToml: () => null,
    now: () => clock,
  });
  return { svc, calls, advance: (ms) => { clock += ms; } };
}

test('invalidate() clears the cache, so the next get() walks the catalog again', async () => {
  const h = harness();
  const first = await h.svc.get('s1');
  assert.equal(first.status, 200);
  assert.equal(h.calls.catalog, 1);
  // Still inside the TTL: no reload.
  await h.svc.get('s1');
  assert.equal(h.calls.catalog, 1, 'within the TTL the cached answer serves');
  h.svc.invalidate();
  await h.svc.get('s1');
  assert.equal(h.calls.catalog, 2, 'after invalidate() the next get() reloads');
  // The reloaded answer is cached again like before: still no third walk.
  await h.svc.get('s1');
  assert.equal(h.calls.catalog, 2, 'a fresh answer after invalidate() is cached again (no reload)');
});

test('invalidate() drops lastGood too, so a later failure no longer serves stale rows', async () => {
  let fail = false;
  const calls = { catalog: 0 };
  const svc = createLeadModelOptions({
    getSessionInfo: (id) => SESSIONS[id] || null,
    loadCatalog: () => { calls.catalog += 1; if (fail) return Promise.reject(new Error('memda down')); return Promise.resolve(CATALOG); },
    listCodexModels: async () => ({ state: 'listed', models: [{ model: 'gpt-5.6-terra', displayName: 'T', description: '', isDefault: true }] }),
    readClaudeSettings: () => null,
    readCodexConfigToml: () => null,
    now: () => 1_000,
  });
  const good = await svc.get('s1');
  assert.equal(good.body.rows.length, 6, 'aliases + catalog rows while Memda is up');
  svc.invalidate();
  fail = true;
  const after = await svc.get('s1');
  assert.equal(after.status, 200);
  assert.equal(after.body.catalog_stale, undefined, 'invalidate() cleared lastGood, so the failure is today\'s shape');
  assert.deepEqual(after.body.rows.map((r) => r.value), ['opus', 'sonnet', 'haiku', 'fable']);
});

test('a load that lost its generation to invalidate() answers the typed supersession and stores nothing', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const calls = { catalog: 0 };
  const svc = createLeadModelOptions({
    getSessionInfo: (id) => SESSIONS[id] || null,
    loadCatalog: async () => { calls.catalog += 1; await gate; return CATALOG; },
    listCodexModels: async () => ({ state: 'listed', models: [] }),
    readClaudeSettings: () => null,
    readCodexConfigToml: () => null,
    now: () => 1_000,
  });
  const inFlight = svc.get('s1');
  svc.invalidate(); // the registry changed while the pre-change walk was still running
  release();
  const res = await inFlight;
  // The in-flight load lost its generation to invalidate(), so its OWN answer is the
  // typed `model_options_superseded` refusal — the pre-change rows are never relabeled as current.
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'model_options_superseded');
  assert.equal(res.body.catalog_stale, undefined, 'a superseded answer serves no rows at all');
  // The pre-change answer must not have been stored: the next get() reloads.
  await svc.get('s1');
  assert.equal(calls.catalog, 2, 'the raced load stored nothing; the next get() reloaded');
});

test('past the TTL with a NEVER-resolving loader, get() returns lastGood without waiting, unflagged, with exactly one background revalidation across 3 concurrent gets', async () => {
  const calls = { catalog: 0 };
  let clock = 1_000;
  // A loader that hands back a promise which never settles: the real failure mode is an 8 s/page
  // hang (requestMemdaAllPages timeout), and stale-while-revalidate must not wait for it.
  const never = new Promise(() => {});
  const svc = createLeadModelOptions({
    getSessionInfo: (id) => SESSIONS[id] || null,
    loadCatalog: () => { calls.catalog += 1; if (calls.catalog > 1) return never; return Promise.resolve(CATALOG); },
    listCodexModels: async () => ({ state: 'listed', models: [{ model: 'gpt-5.6-terra', displayName: 'T', description: '', isDefault: true }] }),
    readClaudeSettings: () => null,
    readCodexConfigToml: () => null,
    now: () => clock,
  });
  const good = await svc.get('s1');
  assert.equal(good.body.rows.length, 6, 'the good load: aliases + the two Anthropic catalog rows');
  assert.equal(calls.catalog, 1);

  clock += 6 * 60 * 1000; // past CACHE_TTL_MS: the fresh answer is gone, lastGood remains
  // The revalidation loader never settles, so these gets resolving at all proves none waited on it.
  const [a, b, c] = await Promise.all([svc.get('s1'), svc.get('s1'), svc.get('s1')]);
  for (const res of [a, b, c]) {
    assert.equal(res.status, 200);
    assert.equal(res.body.rows.length, 6, 'the full good rows, served from lastGood');
    assert.deepEqual(res.body.rows.map((r) => r.value), good.body.rows.map((r) => r.value));
    assert.equal(res.body.not_switchable_count, 1);
    assert.equal(res.body.source, 'aliases+catalog');
    assert.equal(res.body.catalog_stale, undefined, 'merely past the TTL: the last load SUCCEEDED, no stale flag');
    assert.equal(res.body.catalog_error, undefined);
  }
  assert.equal(calls.catalog, 2, 'exactly ONE background revalidation across 3 concurrent gets (singleflight)');
});

test('after a FAILED background load completes, the next get() serves lastGood immediately with catalog_stale + catalog_error', async () => {
  let fail = false;
  let hang = false;
  let held = null; // the one walk `hang` holds open, released by the test
  const calls = { catalog: 0 };
  let clock = 1_000;
  const svc = createLeadModelOptions({
    getSessionInfo: (id) => SESSIONS[id] || null,
    loadCatalog: () => { calls.catalog += 1; if (hang) { hang = false; return new Promise((resolve, reject) => { held = { resolve, reject }; }); } if (fail) return Promise.reject(new Error('memda down')); return Promise.resolve(CATALOG); },
    listCodexModels: async () => ({ state: 'listed', models: [{ model: 'gpt-5.6-terra', displayName: 'T', description: '', isDefault: true }] }),
    readClaudeSettings: () => null,
    readCodexConfigToml: () => null,
    now: () => clock,
  });
  const good = await svc.get('s1');
  assert.equal(good.body.rows.length, 6);
  assert.equal(calls.catalog, 1);

  // Expire the fresh answer, then let the (immediate) background revalidation fail.
  fail = true;
  clock += 6 * 60 * 1000;
  const staleServed = await svc.get('s1'); // serves lastGood unflagged, starts the background load
  assert.equal(staleServed.body.catalog_stale, undefined);
  assert.equal(calls.catalog, 2, 'the background revalidation ran');
  // The background load rejects immediately; give it a macrotask to settle and record lastError.
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  // The next get() serves lastGood IMMEDIATELY (no await on a new walk), now flagged.
  hang = true; // the next walk stays pending until released: the flagged answer resolving proves it did not wait
  const flagged = await svc.get('s1');
  assert.equal(flagged.status, 200);
  assert.equal(flagged.body.catalog_stale, true);
  assert.match(flagged.body.catalog_error, /memda down/);
  assert.equal(flagged.body.rows.length, 6, 'the full good rows, not alias-only');
  assert.deepEqual(flagged.body.rows.map((r) => r.value), good.body.rows.map((r) => r.value));
  // The flagged stale answer also started its own single background revalidation.
  assert.equal(calls.catalog, 3, 'exactly one more background load, not one per get()');
  held.reject(new Error('memda down')); // that held walk now fails too
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  // Healthy again: the next get() still serves the flagged stale answer instantly (the last
  // COMPLETED load failed) while its background revalidation succeeds...
  fail = false;
  const stillStale = await svc.get('s1');
  assert.equal(stillStale.body.catalog_stale, true, 'the last completed load failed, so the flag stays until a good load completes');
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  // ...and once it has, the answer is fresh and clean again.
  const fresh = await svc.get('s1');
  assert.equal(fresh.body.catalog_stale, undefined);
  assert.equal(fresh.body.catalog_error, undefined);
  assert.equal(fresh.body.rows.length, 6);
});

test('invalidate() during a hanging background load means the next get() awaits a fresh load — no lastGood is served', async () => {
  const calls = { catalog: 0 };
  let clock = 1_000;
  // Deterministic, no wall clock: every load hands back a DEFERRED this test resolves explicitly.
  // Load 1 (good) is pre-resolved; load 2 (the background revalidation) hangs until released.
  const deferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  };
  const first = deferred();
  first.resolve(CATALOG);
  const second = deferred();
  const third = deferred();
  const svc = createLeadModelOptions({
    getSessionInfo: (id) => SESSIONS[id] || null,
    loadCatalog: () => {
      calls.catalog += 1;
      if (calls.catalog === 1) return first.promise;
      if (calls.catalog === 2) return second.promise;
      return third.promise;
    },
    listCodexModels: async () => ({ state: 'listed', models: [{ model: 'gpt-5.6-terra', displayName: 'T', description: '', isDefault: true }] }),
    readClaudeSettings: () => null,
    readCodexConfigToml: () => null,
    now: () => clock,
  });
  await svc.get('s1'); // the good load
  assert.equal(calls.catalog, 1);
  clock += 6 * 60 * 1000; // expire; a get() serves lastGood and starts the hanging background load
  const staleServed = await svc.get('s1');
  assert.equal(staleServed.body.catalog_stale, undefined);
  assert.equal(calls.catalog, 2, 'the background load is in flight (and hanging)');

  svc.invalidate(); // the registry changed while that pre-change load hangs

  // No lastGood survives invalidate(): the next get() must AWAIT the fresh load rather than serve
  // stale rows. `third` is still pending, so after a full microtask/macrotask flush the get()
  // must NOT have settled — then resolving `third` releases it with the fresh value.
  let settled = null;
  const awaiting = svc.get('s1').then(
    (res) => { settled = res; return res; },
    (error) => { settled = { rejection: error }; throw error; },
  );
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, null, 'the get() is still pending: with lastGood gone it awaits the fresh load');
  assert.equal(calls.catalog, 3, 'a fresh load was started after invalidate()');
  third.resolve(CATALOG);
  const fresh = await awaiting;
  assert.equal(fresh.status, 200);
  assert.equal(fresh.body.rows.length, 6, 'the fresh load answered, not a stale serve');
  assert.equal(fresh.body.catalog_stale, undefined);
});

test('a failed load with no previous good value is exactly today\'s shape', async () => {
  const h = harness({ catalogError: 'memda down' });
  const res = await h.svc.get('s1');
  assert.equal(res.status, 200);
  // Today's shape: alias-only rows, no count, the error, no stale flag.
  // The rows are exactly the module's own alias rows (never guessed here), and the envelope is
  // the pre-change failure shape: alias-only, no count, the error, NO stale flag.
  const { aliasRows } = require('../lib/lead-model-options');
  // Every answer also publishes its own `config_revision` (the sha256 digest of the
  // SMALL configured-global claim) and `options_generation` (the cache generation it was read
  // under). Both are new here; the two fields are pinned by shape/value next to the unchanged body.
  const { config_revision: configRevision, ...body } = res.body;
  assert.match(configRevision, /^[a-f0-9]{64}$/, 'the configured-global digest is 64 lowercase hex');
  assert.deepEqual(body, {
    ok: true,
    agent: 'claude',
    source: 'aliases',
    rows: aliasRows(),
    cli_default: null,
    not_switchable_count: null,
    catalog_error: 'memda down',
    options_generation: 0,
  });
  await h.svc.get('s1');
  assert.equal(h.calls.catalog, 2, 'still not cached: the next open retries');
});

test('a Codex list failure is unchanged too (list_error, no stale flag)', async () => {
  const h = harness({ codexResult: { state: 'failed', reason: 'binary_absent', error: 'spawn codex ENOENT', models: [] } });
  const res = await h.svc.get('c1');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.rows, []);
  assert.match(res.body.list_error, /binary_absent/);
  assert.equal(res.body.catalog_stale, undefined);
});

// wiring: through the REAL lib/api/models.js configure() (the lesson of the
// native-subagent Clear 503: a dep dropped in configure() ships silently) and the real route
// handler, a registry-changed POST calls the invalidate dep.
test('a registry-changed POST through the real models api configure() calls invalidateLeadModelOptions', async () => {
  const modelsApi = require('../lib/api/models');
  let invalidated = 0;
  const broadcasts = [];
  modelsApi.configure({
    broadcastDataChanged: (...args) => broadcasts.push(args),
    invalidateLeadModelOptions: () => { invalidated += 1; },
  });
  const res = { status: 0, ended: false };
  res.writeHead = function writeHead(status) { this.status = status; };
  res.end = function end() { this.ended = true; };
  modelsApi.handleModelRegistryChanged({ resume() {} }, res);
  assert.equal(invalidated, 1, 'the route handler called the invalidate dep');
  assert.deepEqual(broadcasts, [['model-registry', 'changed']], 'the existing broadcast still happens');
  assert.equal(res.status, 204);
  assert.equal(res.ended, true);
});

test('wiring: the real configure() + a real lead-options service: the POST empties the cache end to end', async () => {
  const modelsApi = require('../lib/api/models');
  const h = harness();
  await h.svc.get('s1');
  assert.equal(h.calls.catalog, 1);
  modelsApi.configure({
    broadcastDataChanged: () => {},
    invalidateLeadModelOptions: () => h.svc.invalidate(),
  });
  const res = { status: 0, ended: false };
  res.writeHead = function writeHead(status) { this.status = status; };
  res.end = function end() { this.ended = true; };
  modelsApi.handleModelRegistryChanged({ resume() {} }, res);
  await h.svc.get('s1');
  assert.equal(h.calls.catalog, 2, 'the POST-dropped cache reloads on the next get()');
});

test('the runtime exposes invalidateLeadOptions on the lead-model-switch service', async () => {
  // Source-level wiring check (the runtime needs a live server's host deps to construct): the
  // expose line must exist so server.js's thunk has a method to call.
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'lead-model-switch-runtime.js'), 'utf8');
  assert.match(source, /service\.invalidateLeadOptions\s*=\s*\(\)\s*=>\s*leadOptions\.invalidate\(\)/,
    'lib/lead-model-switch-runtime.js must expose leadOptions.invalidate() as service.invalidateLeadOptions');
  const wiringSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'server-api-model-bridge-wiring.js'), 'utf8');
  assert.match(wiringSource, /invalidateLeadModelOptions:\s*\(\)\s*=>\s*S\.leadModelSwitch\.invalidateLeadOptions\(\)/,
    'server model/bridge wiring must pass S.leadModelSwitch.invalidateLeadOptions into modelsApi.configure()');
});

// ---------- the structured Memda error code rides along with catalog_error
test('a loadCatalog rejection carrying MEMDA_QUERY_SERVICE_UNAVAILABLE surfaces catalog_error_code and is not cached as fresh', async () => {
  const calls = { catalog: 0 };
  const svc = createLeadModelOptions({
    getSessionInfo: (id) => SESSIONS[id] || null,
    loadCatalog: () => {
      calls.catalog += 1;
      return Promise.reject(Object.assign(new Error('Brain query service unavailable'), { code: 'MEMDA_QUERY_SERVICE_UNAVAILABLE' }));
    },
    listCodexModels: async () => ({ state: 'listed', models: [{ model: 'gpt-5.6-terra', displayName: 'T', description: '', isDefault: true }] }),
    readClaudeSettings: () => null,
    readCodexConfigToml: () => null,
    now: () => 1_000,
  });
  const res = await svc.get('s1');
  assert.equal(res.status, 200);
  assert.equal(res.body.catalog_error, 'Brain query service unavailable');
  assert.equal(res.body.catalog_error_code, 'MEMDA_QUERY_SERVICE_UNAVAILABLE');
  assert.equal(res.body.catalog_stale, undefined, 'a cold failure has no lastGood to flag stale');
  await svc.get('s1');
  assert.equal(calls.catalog, 2, 'the failed load is never cached as fresh: the next open retries');
});

test('a stale answer served after a good load then a failed load carries both catalog_error and catalog_error_code', async () => {
  let fail = false;
  const calls = { catalog: 0 };
  let clock = 1_000;
  const svc = createLeadModelOptions({
    getSessionInfo: (id) => SESSIONS[id] || null,
    loadCatalog: () => {
      calls.catalog += 1;
      if (fail) return Promise.reject(Object.assign(new Error('Brain query service unavailable'), { code: 'MEMDA_QUERY_SERVICE_UNAVAILABLE' }));
      return Promise.resolve(CATALOG);
    },
    listCodexModels: async () => ({ state: 'listed', models: [{ model: 'gpt-5.6-terra', displayName: 'T', description: '', isDefault: true }] }),
    readClaudeSettings: () => null,
    readCodexConfigToml: () => null,
    now: () => clock,
  });
  const good = await svc.get('s1');
  assert.equal(good.body.rows.length, 6);
  assert.equal(calls.catalog, 1);

  // Expire the fresh answer, then let the background revalidation fail with the brain-read code.
  fail = true;
  clock += 6 * 60 * 1000;
  await svc.get('s1'); // serves lastGood unflagged, starts the background load
  assert.equal(calls.catalog, 2, 'the background revalidation ran');
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  // The next get() serves lastGood immediately (no await on a new walk), now flagged with BOTH.
  const flagged = await svc.get('s1');
  assert.equal(flagged.status, 200);
  assert.equal(flagged.body.catalog_stale, true);
  assert.match(flagged.body.catalog_error, /Brain query service unavailable/);
  assert.equal(flagged.body.catalog_error_code, 'MEMDA_QUERY_SERVICE_UNAVAILABLE');
  assert.equal(flagged.body.rows.length, 6, 'the full good rows, not alias-only');
});

// ================================================================================================
// CTM's OWN default model for
// new Claude lead sessions. The store is lib/lead-default-model.js, the two routes are
// lib/api/models.js, and the pin-source widening is
// lib/migrations/v80-session-lead-model-ctm-default.js. Every handle opened below is closed in the
// module-level after() (never leak a handle).
// ================================================================================================

const MIGRATION_DBS = [];
after(() => { for (const db of MIGRATION_DBS) { try { db.close(); } catch { /* best-effort: the handle is already closed */ } } });

// the session-free twin answers the SAME body the session read does, and shares its cache.
test('getForAgent("claude") returns the same rows get(<a claude session>) returns, sharing ONE build', async () => {
  const h = harness();
  const viaAgent = await h.svc.getForAgent('claude');
  assert.equal(viaAgent.status, 200);
  assert.equal(viaAgent.body.ok, true);
  assert.equal(viaAgent.body.agent, 'claude');
  assert.equal(h.calls.catalog, 1, 'the first read walked the catalog once');

  // No session lookup happened, but the session read reuses the very same build.
  const viaSession = await h.svc.get('s1');
  assert.equal(h.calls.catalog, 1, 'the session read served from the agent read\'s cached build');
  assert.deepEqual(viaAgent.body.rows, viaSession.body.rows, 'same rows, same order');
  assert.equal(viaAgent.body.source, viaSession.body.source);
  assert.equal(viaAgent.body.cli_default, viaSession.body.cli_default);

  // The reverse order shares too (the cache is per agent, whichever read builds it).
  const h2 = harness();
  await h2.svc.get('s1');
  const second = await h2.svc.getForAgent('claude');
  assert.equal(h2.calls.catalog, 1, 'getForAgent reused the session read\'s build');
  assert.deepEqual(second.body.rows, viaSession.body.rows);

  // An agent this build does not support is the same typed refusal get() answers.
  const unknown = await h.svc.getForAgent('nope');
  assert.equal(unknown.status, 409);
  assert.equal(unknown.body.code, 'lead_switch_unsupported');
  assert.equal(unknown.body.reason, 'agent_unknown');
  assert.equal(h.calls.catalog, 1, 'a refused agent starts no catalog walk');
});

test('wiring: the runtime exposes getForAgent on the lead-model-switch service', () => {
  // Source-level wiring check (the runtime needs a live server's host deps to construct): the expose
  // line must exist so the models route's thunk has a method to call.
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'lead-model-switch-runtime.js'), 'utf8');
  assert.match(source, /service\.leadOptionsForAgent\s*=\s*\(agent\)\s*=>\s*leadOptions\.getForAgent\(agent\)/,
    'lib/lead-model-switch-runtime.js must expose leadOptions.getForAgent() as service.leadOptionsForAgent');
});

// The production body reader is server/parts/04-handle-memda.js `readJsonRequestBody` (bytes -> JSON,
// a blank body -> {}); this double keeps that one contract so the route tests need no server socket.
function readJsonBody(request) {
  return Promise.resolve(request && request._json !== undefined ? request._json : {});
}

function fakeReq(json) {
  return { _json: json, resume() {} };
}

function fakeRes() {
  const res = { status: 0, ended: false, body: '' };
  res.writeHead = function writeHead(status) { this.status = status; };
  res.end = function end(chunk) { if (chunk) this.body += String(chunk); this.ended = true; };
  return res;
}

function jsonOf(res) { return JSON.parse(res.body); }

// A settings KV double with the production contract (core `settings` getSetting hands back the
// JSON-PARSED value, setSetting stores it), so a stored row round-trips exactly as it does in CTM.
function settingsStore(seed = {}) {
  const map = new Map(Object.entries(seed));
  return {
    map,
    getSetting: (key, fallback = null) => (map.has(key) ? map.get(key) : fallback),
    setSetting: (key, value) => {
      if (value === null || value === undefined) map.delete(key);
      else map.set(key, value);
    },
  };
}

// The REAL route module and the REAL lead-options service, with only the settings row and the body
// reader injected — the same seam `configure()` already carries for the registry-changed notify.
function routeHarness(over = {}) {
  const modelsApi = require('../lib/api/models');
  const h = harness(over);
  const store = settingsStore();
  modelsApi.configure({
    leadOptionsForAgent: (agent) => h.svc.getForAgent(agent),
    getSetting: store.getSetting,
    setSetting: store.setSetting,
    readJsonRequestBody: readJsonBody,
    reportError: () => {},
  });
  return { modelsApi, h, store };
}

const SETTING_KEY = 'claude_lead_default_model';

test('PUT with an offered row stores {v:1,model,set_at}; GET returns it plus cli_default and options', async () => {
  const { modelsApi, h, store } = routeHarness();
  const rows = (await h.svc.getForAgent('claude')).body.rows;

  // GET before any write: no default, the picker's own rows, and the CLI's configured global.
  const before = fakeRes();
  await modelsApi.handleLeadDefaultGet(fakeReq(), before);
  assert.equal(before.status, 200);
  const beforeJson = jsonOf(before);
  assert.equal(beforeJson.ok, true);
  assert.equal(beforeJson.agent, 'claude');
  assert.equal(beforeJson.default, null, 'an unset row is "no default"');
  assert.equal(beforeJson.cli_default, null);
  assert.deepEqual(beforeJson.options, rows.map((row) => ({ value: row.value, label: row.label })));
  for (const option of beforeJson.options) assert.equal(typeof option.label, 'string');

  // PUT an OFFERED row.
  const put = fakeRes();
  await modelsApi.handleLeadDefaultPut(fakeReq({ model: 'opus' }), put);
  assert.equal(put.status, 200);
  const putJson = jsonOf(put);
  assert.equal(putJson.ok, true);
  assert.equal(putJson.default.model, 'opus');
  assert.match(putJson.default.set_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  // Stored as the versioned row the module documents, in the settings KV (never ~/.claude/settings.json).
  assert.deepEqual(store.map.get(SETTING_KEY), { v: 1, model: 'opus', set_at: putJson.default.set_at });

  // GET now returns it, beside the same options and cli_default.
  const after = fakeRes();
  await modelsApi.handleLeadDefaultGet(fakeReq(), after);
  const afterJson = jsonOf(after);
  assert.deepEqual(afterJson.default, { model: 'opus', set_at: putJson.default.set_at });
  assert.deepEqual(afterJson.options, rows.map((row) => ({ value: row.value, label: row.label })));
  assert.equal(afterJson.cli_default, null);
});

test('PUT refuses an unoffered id (model_not_offered) and bad grammar (invalid_model); {model:null} clears', async () => {
  const { modelsApi, h, store } = routeHarness();
  const offered = (await h.svc.getForAgent('claude')).body.rows[0].value;

  // A model that IS one of the picker's rows is accepted.
  const ok = fakeRes();
  await modelsApi.handleLeadDefaultPut(fakeReq({ model: offered }), ok);
  assert.equal(ok.status, 200);
  assert.equal(jsonOf(ok).default.model, offered);

  // Grammatically valid, but not offered on this machine -> 400 model_not_offered (the row is untouched).
  const unoffered = fakeRes();
  await modelsApi.handleLeadDefaultPut(fakeReq({ model: 'model-alpha' }), unoffered);
  assert.equal(unoffered.status, 400);
  assert.equal(jsonOf(unoffered).ok, false);
  assert.equal(jsonOf(unoffered).code, 'model_not_offered');
  assert.equal(store.map.get(SETTING_KEY).model, offered, 'a refused write leaves the stored row alone');

  // Fails the one model-id grammar -> 400 invalid_model.
  const bad = fakeRes();
  await modelsApi.handleLeadDefaultPut(fakeReq({ model: 'not a model id!' }), bad);
  assert.equal(bad.status, 400);
  assert.equal(jsonOf(bad).code, 'invalid_model');

  // A malformed body (no OWN `model` key) is invalid_body, and never silently clears the default.
  const malformed = fakeRes();
  await modelsApi.handleLeadDefaultPut(fakeReq({}), malformed);
  assert.equal(malformed.status, 400);
  assert.equal(jsonOf(malformed).code, 'invalid_body');
  assert.equal(store.map.has(SETTING_KEY), true, 'the default survived the malformed body');

  // `{ model: null }` clears the row...
  const clear = fakeRes();
  await modelsApi.handleLeadDefaultPut(fakeReq({ model: null }), clear);
  assert.equal(clear.status, 200);
  assert.equal(jsonOf(clear).default, null);
  assert.equal(store.map.has(SETTING_KEY), false, 'clearing removes the settings row');
  // ...and GET agrees.
  const get = fakeRes();
  await modelsApi.handleLeadDefaultGet(fakeReq(), get);
  assert.equal(jsonOf(get).default, null);
});

test('GET reports a corrupt stored row as "no default" and reports it through the error sink, never throwing', async () => {
  const { modelsApi, store } = routeHarness();
  const reported = [];
  modelsApi.configure({
    leadOptionsForAgent: async () => ({ status: 200, body: { rows: [], cli_default: null } }),
    getSetting: () => ({ v: 1, model: 'not a model id!', set_at: 'x' }),
    setSetting: store.setSetting,
    readJsonRequestBody: readJsonBody,
    reportError: (error) => reported.push(error),
  });
  const res = fakeRes();
  await modelsApi.handleLeadDefaultGet(fakeReq(), res);
  assert.equal(res.status, 200);
  assert.equal(jsonOf(res).default, null, 'an invalid stored model is no default');
  assert.equal(reported.length, 1, 'the reason was REPORTed');
});

// ------------------------------------------------------------------------------------------------
// the pin-source migration. It runs against a raw in-memory handle seeded with the REAL v54
// DDL, so the rebuild is proved on the exact table production has.
// ------------------------------------------------------------------------------------------------

test('v80 keeps every row equal and admits ctm-default, still rejecting an unknown source', () => {
  const Database = require('better-sqlite3');
  const { migrateToV54 } = require('../lib/migrations/v54-session-lead-model');
  const {
    ensureSessionLeadModelCtmDefaultSchema,
    SESSION_LEAD_MODEL_SOURCE_CHECK,
    SESSION_LEAD_MODEL_SOURCE_CHECK_WIDENED,
  } = require('../lib/migrations/v80-session-lead-model-ctm-default');

  const db = new Database(':memory:');
  MIGRATION_DBS.push(db);
  // The FK parent the v54 table references (the session_lead_model pin is per session).
  db.exec('CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY)');
  migrateToV54({ getDb: () => db, setSchemaVersion: () => {}, log: { log() {} } });
  db.exec("INSERT INTO ctm_sessions (id) VALUES ('sess-a'), ('sess-b'), ('sess-c')");

  const insert = db.prepare(
    'INSERT INTO session_lead_model (ctm_session_id, agent, model, source, evidence_id, process_generation, updated_at) VALUES (?,?,?,?,?,?,?)',
  );
  insert.run('sess-a', 'claude', 'model-alpha', 'native-command', null, 3, '2026-11-20T00:00:00.000Z');
  insert.run('sess-b', 'claude', 'model-beta', 'ctm-switch', 'ev-1', 0, '2026-11-19T00:00:00.000Z');
  const before = db.prepare('SELECT * FROM session_lead_model ORDER BY ctm_session_id').all();
  assert.equal(before.length, 2);

  // Precondition: the ladder left the narrow v54 CHECK (so the widen below is real).
  const preSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='session_lead_model'").get().sql;
  assert.ok(preSql.includes(SESSION_LEAD_MODEL_SOURCE_CHECK));
  assert.equal(preSql.includes("'ctm-default'"), false);

  // The rebuild.
  assert.deepEqual(ensureSessionLeadModelCtmDefaultSchema({ getDb: () => db }), { rebuilt: true });

  // Every pre-existing row survives byte for byte, and the widened CHECK is in place.
  const after = db.prepare('SELECT * FROM session_lead_model ORDER BY ctm_session_id').all();
  assert.deepEqual(after, before, 'every row and column is preserved');
  const postSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='session_lead_model'").get().sql;
  assert.ok(postSql.includes(SESSION_LEAD_MODEL_SOURCE_CHECK_WIDENED));
  assert.equal(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='session_lead_model__pre_ctm_default'").get(), undefined, 'the staging table is gone');

  // 'ctm-default' is now an admitted source...
  insert.run('sess-c', 'claude', 'model-gamma', 'ctm-default', null, 1, '2026-11-21T00:00:00.000Z');
  assert.equal(db.prepare("SELECT source FROM session_lead_model WHERE ctm_session_id = 'sess-c'").get().source, 'ctm-default');

  // ...and an unknown source is STILL rejected (the widen added one value, not "anything").
  assert.throws(
    () => insert.run('sess-d', 'claude', 'model-delta', 'bogus', null, 1, '2026-11-21T00:00:00.000Z'),
    /CHECK constraint failed/i,
  );

  // Idempotent: a table that already admits 'ctm-default' is left alone, and an absent table is a no-op.
  assert.deepEqual(ensureSessionLeadModelCtmDefaultSchema({ getDb: () => db }), { rebuilt: false });
  const empty = new Database(':memory:');
  MIGRATION_DBS.push(empty);
  assert.deepEqual(ensureSessionLeadModelCtmDefaultSchema({ getDb: () => empty }), { rebuilt: false });
  assert.throws(() => ensureSessionLeadModelCtmDefaultSchema({}), /getDb is required/);
});

// ------------------------------------------------------------------------------------------------
// The widen must be reached on a FRESH DB's FIRST boot, where the v54 ladder step
// that creates `session_lead_model` runs AFTER the boot-ensures catalog. A real boot needs `../db`
// (which the tier classifier would move this file to the integration tier), so the true boot proof is
// an out-of-tree probe (report); this is the same claim as a unit assertion on the boot path itself:
// the v80 ensure is called from `migrateSchemaIfNeeded` AFTER the post-v18 ladder, not only from the
// PRE-v18 ensures catalog (whose `_tableSql()` read no-ops while step 54 has not run yet).
// ------------------------------------------------------------------------------------------------

test('the boot path widens session_lead_model AFTER the post-v18 ladder (fresh-DB first boot)', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(__dirname, '..', 'db', 'parts', '05-migrate-to.js'), 'utf8');

  const ladder = source.indexOf('_applyRegisteredMigrationSteps(postV18Versions)');
  // The LAST call site is the post-ladder one — the catalog entry earlier in the file also names it.
  const widen = source.lastIndexOf('ensureSessionLeadModelCtmDefaultSchema(');
  const catalogEntry = source.indexOf("label: 'session-lead-model-ctm-default'");

  assert.ok(ladder >= 0, 'migrateSchemaIfNeeded applies the post-v18 ladder');
  assert.ok(widen >= 0, 'the v80 widen is called from the boot path');
  assert.ok(widen > ladder,
    'the widen runs AFTER the post-v18 ladder — ladder step 54 is what creates session_lead_model, so the PRE-v18 catalog pass found no table on a fresh boot');
  assert.ok(catalogEntry >= 0 && catalogEntry < ladder,
    'the ensures-catalog entry is the PRE-v18 pass (kept for a database whose table already exists), and is NOT the guarantee');

  // The table the widen targets is v54's, and v54's CHECK is the narrow one — so this boot-path call
  // is load-bearing, not decorative.
  const v54 = fs.readFileSync(path.join(__dirname, '..', 'lib', 'migrations', 'v54-session-lead-model.js'), 'utf8');
  assert.ok(v54.includes("source IN ('native-command','ctm-switch')"), 'v54 creates the narrow v54 CHECK the widen replaces');
});
