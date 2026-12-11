'use strict';

// The Portkey gateway host resolver and the
// asynchronous writes built on it.
//
// Every test here injects its own `fetchImpl`/`fetchFn` — nothing in this file
// may ever reach the network — and asserts against the REAL brain rows and kv
// the resolver writes, never against a mock of the resolver itself.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const brain = require('../brain');
const { handleModelAdminApi } = require('../http/model-admin');
const { buildGatewaySummary } = require('../http/model-gateways');
const {
  candidateHostsFor,
  classifyProbe,
  resolvePortkeyGatewayHost,
  resolutionInFlight,
  startResolution,
} = require('../llm/portkey-resolve');
const { portkeyIntegrationRowId, portkeyHostKey } = require('../llm/portkey');

// `redirect: 'manual'` is now the DEFAULT for every
// request in the Portkey path (llm/portkey-sync.js `fetchJsonOrError`), not
// just the resolver's probe — so it no longer distinguishes a probe from the
// scoped sync's own reads. What does distinguish them is the single-row page:
// the resolver reads ONE page of ONE model (`?offset=0&limit=1`),
// while the sync pages the catalog at PORTKEY_CATALOG_PAGE_SIZE.
function isProbeRequest(url) {
  return /\/models\?offset=0&limit=1\b/.test(String(url));
}

function makeJsonReq(method, body) {
  const req = Readable.from([Buffer.from(JSON.stringify(body || {}))]);
  req.method = method;
  req.headers = { 'content-type': 'application/json' };
  return req;
}

function makeRes() {
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  return {
    statusCode: 200,
    headers: {},
    body: '',
    done,
    writeHead(status, headers) { this.statusCode = status; this.headers = headers || {}; },
    end(chunk) { if (chunk) this.body += chunk.toString(); resolveDone(); },
  };
}

async function dispatch(pathname, method, body) {
  const req = makeJsonReq(method, body);
  const res = makeRes();
  await handleModelAdminApi(req, res, new URL('http://localhost' + pathname));
  await res.done;
  return { status: res.statusCode, body: JSON.parse(res.body || '{}') };
}

function withBrainDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-portkey-resolve-'));
  brain.closeDb(true);
  brain.initDb(path.join(dir, 'brain.db'));
  return (async () => {
    try {
      await fn();
    } finally {
      brain.closeDb(true);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  })();
}

function seedGateway(id, { baseUrl = 'https://api.portkey.ai/v1', apiKey = 'unit-resolve-key', enabled = 1 } = {}) {
  brain.upsertModelProvider({
    id,
    name: `Portkey Gateway (${id})`,
    type: 'portkey_gateway',
    baseUrl,
    apiKeyEncrypted: apiKey,
    customHeaders: JSON.stringify({}),
    enabled,
  });
}

function seedIntegration({ gatewayId, slug, type = 'anthropic', models = [], lastSuccessAt = new Date().toISOString() }) {
  const gateway = brain.getModelProviderWithKey(gatewayId);
  const rowId = portkeyIntegrationRowId(gatewayId, slug);
  brain.upsertModelProvider({
    id: rowId,
    name: `${type} via ${gateway.name}`,
    type,
    baseUrl: gateway.base_url,
    apiKeyEncrypted: gateway.api_key_encrypted,
    customHeaders: JSON.stringify({ 'x-portkey-provider': `@${slug}` }),
    enabled: 1,
  });
  brain.setKv(`portkey_integration:${rowId}`, JSON.stringify({
    gateway_id: gatewayId, slug, created_at: new Date().toISOString(), last_success_at: lastSuccessAt, last_error: '',
  }));
  for (const modelId of models) {
    brain.upsertModelRegistryEntry({
      id: `${rowId}:${modelId}`,
      providerId: rowId,
      modelId,
      displayName: modelId,
      capabilities: ['chat'],
      enabled: true,
      source: 'portkey',
      gatewayType: 'portkey',
      verificationStatus: 'live',
    });
  }
  return rowId;
}

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, async json() { return body; } };
}

const CATALOG_OK = { data: [], total: 0 };
const WRONG_HOST = { error: { code: '033', message: 'wrong data plane' } };
const KEY_LIMITED = { error: { code: 'AB03', message: 'You do not have enough permissions' } };

function keyScopeOf(gatewayId) {
  return JSON.parse(brain.getKv(`portkey_gateway:${gatewayId}:key_scope`) || '{}');
}

function summaryFor(gatewayId) {
  const entry = buildGatewaySummary(brain).find((gw) => gw.id === gatewayId);
  assert.ok(entry, `expected gateway ${gatewayId} in the summary`);
  return entry;
}

// Drain every in-flight resolution for this gateway (a settled run can start
// no new one by itself — there is no timer anywhere in this feature).
async function settle(gatewayId) {
  for (let i = 0; i < 50; i += 1) {
    const inflight = resolutionInFlight(gatewayId);
    if (!inflight) return;
    await inflight;
  }
  assert.fail(`resolution for ${gatewayId} never settled`);
}

test('a 033 on the stored host and a 200 on a sibling host moves the row to the sibling', async () => {
  await withBrainDb(async () => {
    // Row A: the host the user already proved works.
    seedGateway('portkey-gateway-a', { baseUrl: 'https://h1.example/v1', apiKey: 'a-key' });
    seedIntegration({ gatewayId: 'portkey-gateway-a', slug: 'anthropic-prod', models: ['m1'] });
    // Row B: same key K, sitting on a host the user DID name, which answers
    // 033. (It must not be the public default: the fix made
    // the default never count as user-set, so a row sitting on it would try
    // the sibling FIRST and this test would never exercise the 033 → sibling
    // move. That blank-URL case is its own test below.)
    seedGateway('portkey-gateway-b', { baseUrl: 'https://own.example/v1', apiKey: 'b-key' });

    const fetched = [];
    const fetchImpl = async (url) => {
      const u = String(url);
      fetched.push(u);
      // The control plane (used by the scoped sync that follows a win) is a
      // different endpoint from the data-plane catalog the resolver probes.
      if (u.includes('/providers')) return jsonResponse(200, { data: [], total: 0 });
      if (u.includes('h1.example')) return jsonResponse(200, CATALOG_OK);
      if (u.includes('own.example')) return jsonResponse(403, WRONG_HOST);
      return jsonResponse(404, {});
    };

    const result = await resolvePortkeyGatewayHost({
      brainApi: brain, gatewayId: 'portkey-gateway-b', reason: 'check', fetchImpl,
    });

    assert.equal(result.status, 'win');
    assert.equal(result.chosen_host, 'https://h1.example/v1');
    assert.equal(result.changed_base_url, true);
    assert.equal(result.synced, true);
    assert.equal(result.attempts.length, 2);
    assert.deepEqual(result.attempts.map((a) => a.verdict), ['wrong_host', 'win']);

    assert.equal(brain.getModelProviderWithKey('portkey-gateway-b').base_url, 'https://h1.example/v1');
    assert.equal(brain.getKv('portkey_gateway:portkey-gateway-b:needs_data_plane_url'), '');
    assert.equal(keyScopeOf('portkey-gateway-b').can_list_catalog, true);
    assert.equal(keyScopeOf('portkey-gateway-b').last_error, null);
  });
});

test('every candidate answers 033 — needs_data_plane_url, base_url untouched', async () => {
  await withBrainDb(async () => {
    seedGateway('portkey-gateway-sib', { baseUrl: 'https://sibling.example/v1', apiKey: 'sib-key' });
    seedGateway('portkey-gateway-b', { baseUrl: 'https://own.example/v1', apiKey: 'b-key' });

    const fetchImpl = async () => jsonResponse(403, WRONG_HOST);
    const result = await resolvePortkeyGatewayHost({
      brainApi: brain, gatewayId: 'portkey-gateway-b', reason: 'check', fetchImpl,
    });

    assert.equal(result.status, 'needs_data_plane_url');
    assert.equal(result.chosen_host, null);
    assert.equal(result.attempts.length, 3, 'own host, the sibling, then the public default');
    assert.ok(result.attempts.every((a) => a.verdict === 'wrong_host'));
    assert.equal(brain.getModelProviderWithKey('portkey-gateway-b').base_url, 'https://own.example/v1');
    assert.equal(brain.getKv('portkey_gateway:portkey-gateway-b:needs_data_plane_url'), '1');
  });
});

test('403 AB03 on the first host stops the run, keeps the host, and still syncs', async () => {
  await withBrainDb(async () => {
    seedGateway('portkey-gateway-sib', { baseUrl: 'https://sibling.example/v1', apiKey: 'sib-key' });
    seedGateway('portkey-gateway-b', { baseUrl: 'https://own.example/v1', apiKey: 'b-key' });

    const probes = [];
    const other = [];
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (isProbeRequest(u)) probes.push(u); else other.push({ url: u, init: init || {} });
      if (u.includes('/providers')) return jsonResponse(403, KEY_LIMITED);
      return jsonResponse(403, KEY_LIMITED);
    };
    const result = await resolvePortkeyGatewayHost({
      brainApi: brain, gatewayId: 'portkey-gateway-b', reason: 'check', fetchImpl,
    });

    assert.equal(result.status, 'key_limited');
    assert.equal(result.attempts.length, 1);
    assert.equal(probes.length, 1, `exactly one probe; got ${JSON.stringify(probes)}`);
    assert.ok(probes[0].includes('own.example'));
    assert.equal(probes.some((u) => u.includes('sibling.example')), false, 'the next host was never probed');

    // AB03 means the HOST accepted the key and refused only the listing —
    // so the host is kept and the scoped sync still runs (its per-slug
    // data-plane fallback can still land models for a key that cannot list).
    assert.equal(result.synced, true);
    assert.equal(other.some((c) => c.url.includes('/providers')), true, 'the scoped sync ran');
    assert.ok(other.every((c) => c.url.includes('own.example') || c.url.includes('api.portkey.ai')), 'the sync stayed on this gateway');
    // Extended: every key-carrying request in
    // the Portkey path — the sync's discovery and catalog reads, not just the
    // resolver's probe — must refuse to follow a 3xx, or undici would carry
    // x-portkey-api-key to a host outside the allow-list.
    for (const call of other) {
      assert.equal(call.init.redirect, 'manual', `non-probe request must set redirect:'manual' (${call.url})`);
    }
    assert.equal(brain.getModelProviderWithKey('portkey-gateway-b').base_url, 'https://own.example/v1', 'base_url unchanged');
    assert.equal(keyScopeOf('portkey-gateway-b').can_list_catalog, false);
  });
});

// A rejected key is a credential fact, and the card must say so.
test('a 401 on the first host ends key_rejected and classifies as credential_rejected', async () => {
  await withBrainDb(async () => {
    seedGateway('portkey-gateway-sib', { baseUrl: 'https://sibling.example/v1', apiKey: 'sib-key' });
    seedGateway('portkey-gateway-b', { baseUrl: 'https://own.example/v1', apiKey: 'b-key' });

    const probes = [];
    const fetchImpl = async (url) => { probes.push(String(url)); return jsonResponse(401, { error: { message: 'unauthorized' } }); };
    const result = await resolvePortkeyGatewayHost({
      brainApi: brain, gatewayId: 'portkey-gateway-b', reason: 'check', fetchImpl,
    });

    assert.equal(result.status, 'key_rejected');
    assert.equal(result.synced, false);
    assert.equal(probes.length, 1, 'a rejected key is never spent on a second host');
    const scope = keyScopeOf('portkey-gateway-b');
    assert.equal(scope.can_list_providers, false);
    assert.equal(scope.can_list_catalog, false);
    assert.equal(scope.last_error.status, 401);
    assert.equal(summaryFor('portkey-gateway-b').state, 'credential_rejected');
  });
});

// key_rejected is conclusive and outranks the host
// question — even a gateway flagged needs_data_plane_url from a prior run
// must clear that flag once a rejected key ends the run, so the card reads
// "Key rejected" instead of "Which gateway URL" (a later credential write
// re-resolves anyway).
test('key_rejected clears a stale needs_data_plane_url flag', async () => {
  await withBrainDb(async () => {
    seedGateway('portkey-gateway-b', { baseUrl: 'https://own.example/v1', apiKey: 'b-key' });
    brain.setKv('portkey_gateway:portkey-gateway-b:needs_data_plane_url', '1');

    const fetchImpl = async () => jsonResponse(401, { error: { message: 'unauthorized' } });
    const result = await resolvePortkeyGatewayHost({
      brainApi: brain, gatewayId: 'portkey-gateway-b', reason: 'check', fetchImpl,
    });

    assert.equal(result.status, 'key_rejected');
    assert.equal(brain.getKv('portkey_gateway:portkey-gateway-b:needs_data_plane_url'), '',
      'a rejected key is conclusive — the host question is moot');
    assert.equal(summaryFor('portkey-gateway-b').state, 'credential_rejected');
  });
});

// The settled log line lists a
// per-host verdict so a boot pass that loses to a later sync pass is
// diagnosable from the log alone, without touching the API keys.
test('the settled log line carries verdicts=<host>:<verdict>:<status>:<code> per attempt', async () => {
  await withBrainDb(async () => {
    seedGateway('portkey-gateway-sib', { baseUrl: 'https://sibling.example/v1', apiKey: 'sib-key' });
    seedGateway('portkey-gateway-b', { baseUrl: 'https://own.example/v1', apiKey: 'b-key' });

    const fetchImpl = async (url) => {
      if (String(url).includes('own.example')) return jsonResponse(403, WRONG_HOST);
      return jsonResponse(200, { data: [{ id: '@slug/model-a' }], total: 1 });
    };

    const originalLog = console.log;
    const captured = [];
    console.log = (...args) => { captured.push(args.join(' ')); };
    let result;
    try {
      result = await resolvePortkeyGatewayHost({
        brainApi: brain, gatewayId: 'portkey-gateway-b', reason: 'boot', fetchImpl,
      });
    } finally {
      console.log = originalLog;
    }

    assert.equal(result.status, 'win');
    const line = captured.find((entry) => entry.includes('[portkey-resolve] boot'));
    assert.ok(line, `expected a settled resolve log line; got: ${JSON.stringify(captured)}`);
    assert.match(line, /verdicts=own\.example:wrong_host:403:033,sibling\.example:win:200:/);
  });
});

// A run that reached no host at all must not erase the operator's flag.
test('an all-unreachable run leaves needs_data_plane_url exactly as it was', async () => {
  await withBrainDb(async () => {
    seedGateway('portkey-gateway-b', { baseUrl: 'https://own.example/v1', apiKey: 'b-key' });
    brain.setKv('portkey_gateway:portkey-gateway-b:needs_data_plane_url', '1');

    const fetchImpl = async () => { throw new Error('connect ECONNREFUSED'); };
    const result = await resolvePortkeyGatewayHost({
      brainApi: brain, gatewayId: 'portkey-gateway-b', reason: 'check', fetchImpl,
    });

    assert.equal(result.status, 'unreachable');
    assert.ok(result.attempts.every((attempt) => attempt.verdict === 'unreachable'));
    assert.equal(brain.getKv('portkey_gateway:portkey-gateway-b:needs_data_plane_url'), '1',
      'a network outage must not report "the data plane is fine now"');
  });
});

// The 5 s budget is per HOST, so the probe reads one page — never N pages
// of one host multiplied by the per-request timeout.
test('the probe issues exactly one request per host even when the catalog pages', async () => {
  await withBrainDb(async () => {
    seedGateway('portkey-gateway-b', { baseUrl: 'https://own.example/v1', apiKey: 'b-key' });

    const probes = [];
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (isProbeRequest(u)) probes.push(u);
      // A host with 5,000 models: `total` far larger than one page.
      return jsonResponse(200, { data: [{ id: '@slug/model-a' }], total: 5000 });
    };
    const result = await resolvePortkeyGatewayHost({
      brainApi: brain, gatewayId: 'portkey-gateway-b', reason: 'check', fetchImpl,
    });

    assert.equal(result.status, 'win');
    assert.equal(probes.length, 1, `one probe request for one host; got ${JSON.stringify(probes)}`);
    assert.match(probes[0], /limit=1\b/, 'the probe asks for a single row, not the whole catalog');
  });
});

test('PATCH {baseUrl} returns immediately while the probe is still in flight', async () => {
  await withBrainDb(async () => {
    const created = await dispatch('/api/models/gateways/portkey', 'POST', {
      label: 'slow', apiKey: 'unit-slow-key', baseUrl: 'https://slow.example/v1',
    });
    const gatewayId = created.body.provider.id;
    await settle(gatewayId);

    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      await gate;
      return String(url).includes('/models') ? jsonResponse(200, CATALOG_OK) : jsonResponse(200, { data: [], total: 0 });
    };
    let patch;
    try {
      // The probe's fetch is held open for the whole PATCH. The response
      // arriving at all is the proof that the write does not await the
      // network — deterministic, unlike a wall-clock budget.
      patch = await dispatch(`/api/models/gateways/portkey/${gatewayId}`, 'PATCH', { baseUrl: 'https://slow2.example/v1' });
      assert.ok(resolutionInFlight(gatewayId), 'the PATCH returned while its resolution was still running');
      assert.equal(patch.body.resolution_started, true);
      assert.equal(patch.body.state, 'resolving');
      // The summary agrees while the job is still running.
      assert.equal(summaryFor(gatewayId).state, 'resolving');
      assert.equal(summaryFor(gatewayId).resolution.status, 'running');
      release();
      await settle(gatewayId);
    } finally {
      release();
      globalThis.fetch = realFetch;
    }

    const after = summaryFor(gatewayId);
    assert.equal(after.resolution.status, 'win');
    assert.notEqual(after.state, 'resolving');
    // GET …/:id serves the same object the card polls.
    const one = await dispatch(`/api/models/gateways/portkey/${gatewayId}`, 'GET');
    assert.equal(one.status, 200);
    assert.equal(one.body.gateway.id, gatewayId);
    assert.equal(one.body.gateway.resolution.status, 'win');
  });
});

// The closed-allow-list guard.
test('only allow-listed https origins are probed, redirect is manual, a 302 stops the run', async () => {
  await withBrainDb(async () => {
    seedGateway('portkey-gateway-plain', { baseUrl: 'http://plain.example/v1', apiKey: 'plain-key' });
    seedGateway('portkey-gateway-redirect', { baseUrl: 'https://redirect.example/v1', apiKey: 'redirect-key' });
    seedGateway('portkey-gateway-b', { baseUrl: 'https://own.example/v1', apiKey: 'b-key' });

    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url: String(url), init: init || {} });
      const u = String(url);
      if (u.includes('own.example')) return jsonResponse(403, WRONG_HOST);
      // A redirect answer, surfaced (not followed) because of redirect:'manual'.
      if (u.includes('redirect.example')) return { ok: false, status: 302, async json() { return {}; } };
      return jsonResponse(403, WRONG_HOST);
    };

    const result = await resolvePortkeyGatewayHost({
      brainApi: brain, gatewayId: 'portkey-gateway-b', reason: 'check', fetchImpl,
    });

    const allowed = new Set(['https://own.example', 'https://redirect.example', 'https://api.portkey.ai']);
    for (const call of calls) {
      const origin = new URL(call.url).origin;
      assert.ok(allowed.has(origin), `probed an origin outside the allow-list: ${origin}`);
      assert.equal(call.init.redirect, 'manual', `every probe must set redirect:'manual' (${call.url})`);
    }
    assert.equal(calls.some((c) => c.url.includes('plain.example')), false, 'an http:// sibling is never probed');

    const redirectCalls = calls.filter((c) => c.url.includes('redirect.example'));
    assert.equal(redirectCalls.length, 1, 'a 302 answer must not produce a second request');
    const redirectAttempt = result.attempts.find((a) => a.host.includes('redirect.example'));
    assert.equal(redirectAttempt.verdict, 'key_rejected');
    assert.equal(result.status, 'key_rejected');
    // api.portkey.ai is candidate 3 and the run stopped before it.
    assert.equal(calls.some((c) => c.url.includes('api.portkey.ai')), false);
  });
});

// (unit half): candidateHostsFor is the whole allow-list.
test('candidateHostsFor is own -> https siblings -> default, deduped by host key, http dropped', async () => {
  await withBrainDb(async () => {
    seedGateway('gw-own', { baseUrl: 'https://Own.Example/v1', apiKey: 'k-own' });
    seedGateway('gw-dup', { baseUrl: 'https://own.example/v1/', apiKey: 'k-dup' });
    seedGateway('gw-http', { baseUrl: 'http://plain.example/v1', apiKey: 'k-http' });
    seedGateway('gw-sib', { baseUrl: 'https://sib.example/v1', apiKey: 'k-sib' });

    assert.deepEqual(
      candidateHostsFor({ brainApi: brain, gatewayId: 'gw-own', ownBaseUrl: 'https://Own.Example/v1' }),
      ['https://Own.Example/v1', 'https://sib.example/v1', 'https://api.portkey.ai/v1'],
      'own host first, the http sibling dropped, the case/slash duplicate deduped, default last'
    );

    // The one "not user-set" case: the row sits on the public default, which
    // a blank-URL create stores verbatim, so it never proves the user typed
    // it — the default is tried LAST, not first. This ordering no longer
    // waits for the 033 flag, because on the FIRST resolution
    // there is no flag yet and a 401 on the default would end the run before
    // the sibling that would have won was ever tried.
    seedGateway('gw-defaulted', { baseUrl: 'https://api.portkey.ai/v1', apiKey: 'k-def' });
    const defaulted = candidateHostsFor({ brainApi: brain, gatewayId: 'gw-defaulted', ownBaseUrl: 'https://api.portkey.ai/v1' });
    // Sibling order follows the registry's own row order, so compare host
    // keys, not the raw strings one of two same-host rows happens to store.
    assert.deepEqual(
      defaulted.map(portkeyHostKey),
      ['https://own.example/v1', 'https://sib.example/v1', 'https://api.portkey.ai/v1'],
      'the wrongly-defaulted row tries the hosts the user named FIRST and the default last'
    );

    // The 033 flag changes nothing either way — the default's position is a
    // fact about the URL, not about a flag that only exists after a probe.
    brain.setKv('portkey_gateway:gw-defaulted:needs_data_plane_url', '1');
    assert.deepEqual(
      candidateHostsFor({ brainApi: brain, gatewayId: 'gw-defaulted', ownBaseUrl: 'https://api.portkey.ai/v1' }).map(portkeyHostKey),
      ['https://own.example/v1', 'https://sib.example/v1', 'https://api.portkey.ai/v1']
    );
  });
});

// The blank-URL create case, end to end — the row
// stores the public default, a sibling host answers 200 and the default would
// have answered 401. Before the fix the default counted as user-set on the
// FIRST resolution (no 033 flag yet), so the run probed it first, stopped on
// `key_rejected`, and the sibling that owns the key was never tried.
test('a blank-URL row on the public default tries the sibling first and wins there', async () => {
  await withBrainDb(async () => {
    seedGateway('portkey-gateway-h1', { baseUrl: 'https://h1.example/v1', apiKey: 'h1-key' });
    seedGateway('portkey-gateway-blank', { baseUrl: 'https://api.portkey.ai/v1', apiKey: 'blank-key' });

    const probes = [];
    const fetchImpl = async (url) => {
      const u = String(url);
      if (isProbeRequest(u)) probes.push(u);
      if (u.includes('/providers')) return jsonResponse(200, { data: [], total: 0 });
      if (u.includes('h1.example')) return jsonResponse(200, CATALOG_OK);
      if (u.includes('api.portkey.ai')) return jsonResponse(401, { error: { code: '', message: 'unauthorized' } });
      return jsonResponse(404, {});
    };

    const result = await resolvePortkeyGatewayHost({
      brainApi: brain, gatewayId: 'portkey-gateway-blank', reason: 'check', fetchImpl,
    });

    assert.equal(result.status, 'win');
    assert.equal(result.chosen_host, 'https://h1.example/v1');
    assert.equal(result.attempts.length, 1, 'the sibling won on the first probe');
    assert.deepEqual(result.attempts.map((a) => a.verdict), ['win']);
    assert.equal(probes.length, 1, `exactly one probe; got ${JSON.stringify(probes)}`);
    assert.ok(probes[0].includes('h1.example'), 'the FIRST probe went to the sibling, not the public default');
    assert.equal(probes.some((u) => u.includes('api.portkey.ai')), false, 'the public default was never probed');
    assert.equal(brain.getModelProviderWithKey('portkey-gateway-blank').base_url, 'https://h1.example/v1');
  });
});

test('classifyProbe maps every documented answer to one verdict', () => {
  assert.equal(classifyProbe({ status: 200, code: '' }), 'win');
  assert.equal(classifyProbe({ status: 403, code: '033' }), 'wrong_host');
  assert.equal(classifyProbe({ status: 403, code: 'AB03' }), 'key_limited');
  assert.equal(classifyProbe({ status: 403, code: 'other' }), 'key_rejected');
  assert.equal(classifyProbe({ status: 401, code: '' }), 'key_rejected');
  assert.equal(classifyProbe({ status: 302, code: '' }), 'key_rejected');
  assert.equal(classifyProbe({ status: 500, code: '' }), 'key_rejected');
  assert.equal(classifyProbe({ status: null, code: '' }), 'unreachable');
  assert.equal(classifyProbe({ status: 0, code: '' }), 'unreachable');
});

test('20 concurrent PATCHes + 5 probes on one row run exactly one resolution pass', async () => {
  await withBrainDb(async () => {
    const created = await dispatch('/api/models/gateways/portkey', 'POST', {
      label: 'busy', apiKey: 'unit-busy-key', baseUrl: 'https://busy.example/v1',
    });
    const gatewayId = created.body.provider.id;
    await settle(gatewayId);
    seedGateway('portkey-gateway-winner', { baseUrl: 'https://winner.example/v1', apiKey: 'winner-key' });

    const probeCalls = [];
    let releaseProbes;
    const allRequestsIssued = new Promise((resolve) => { releaseProbes = resolve; });
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      // Only the resolver sets redirect:'manual' — that is what makes a
      // request a PROBE rather than the scoped sync's own catalog read.
      if (isProbeRequest(u)) probeCalls.push(u);
      // Hold the first pass open until all 25 requests have been answered,
      // so every one of them arrives while a resolution IS in flight.
      await allRequestsIssued;
      if (u.includes('busy.example')) return jsonResponse(403, WRONG_HOST);
      return jsonResponse(200, CATALOG_OK);
    };
    try {
      const requests = [];
      for (let i = 0; i < 20; i += 1) {
        requests.push(dispatch(`/api/models/gateways/portkey/${gatewayId}`, 'PATCH', { baseUrl: 'https://busy.example/v1' }));
      }
      for (let i = 0; i < 5; i += 1) {
        requests.push(dispatch(`/api/models/gateways/portkey/${gatewayId}/probe`, 'POST', {}));
      }
      const results = await Promise.all(requests);
      for (const r of results) assert.equal(r.status, 200);
      releaseProbes();
      await settle(gatewayId);
    } finally {
      releaseProbes();
      globalThis.fetch = realFetch;
    }

    const resolution = keyScopeOf(gatewayId).resolution;
    assert.equal(resolution.status, 'win');
    assert.equal(brain.getModelProviderWithKey(gatewayId).base_url, 'https://winner.example/v1');
    // One pass: the two candidate probes, and no attempt recorded twice.
    assert.equal(probeCalls.length, 2, `one resolution pass = 2 host probes; got ${JSON.stringify(probeCalls)}`);
    assert.deepEqual(resolution.attempts.map((a) => a.host), ['https://busy.example/v1', 'https://winner.example/v1']);
  });
});

test('a run whose row changed under it records stale and is re-run once against the new credential', async () => {
  await withBrainDb(async () => {
    seedGateway('portkey-gateway-stale', { baseUrl: 'https://stale.example/v1', apiKey: 'stale-key' });
    seedGateway('portkey-gateway-new-home', { baseUrl: 'https://newhome.example/v1', apiKey: 'other-key' });

    let changedMidRun = false;
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (!changedMidRun) {
        changedMidRun = true;
        // The user saved a new key AND a new host while this probe was in
        // flight — everything this run is about to write is about a
        // credential that no longer exists.
        brain.upsertModelProvider({
          id: 'portkey-gateway-stale',
          name: 'Portkey Gateway (portkey-gateway-stale)',
          type: 'portkey_gateway',
          baseUrl: 'https://newhome.example/v1',
          apiKeyEncrypted: 'a-completely-different-key',
          customHeaders: JSON.stringify({}),
          enabled: 1,
        });
      }
      if (u.includes('/providers')) return jsonResponse(200, { data: [], total: 0 });
      return jsonResponse(200, CATALOG_OK);
    };

    // Spy on the kv writes so the transient stale record is provable even
    // though the follow-up run overwrites it.
    const realSetKv = brain.setKv;
    const scopeWrites = [];
    brain.setKv = (key, value) => {
      if (key === 'portkey_gateway:portkey-gateway-stale:key_scope') scopeWrites.push(String(value || ''));
      return realSetKv(key, value);
    };
    let result;
    try {
      result = await startResolution({ brainApi: brain, gatewayId: 'portkey-gateway-stale', reason: 'check' });
      await settle('portkey-gateway-stale');
    } finally {
      brain.setKv = realSetKv;
      globalThis.fetch = realFetch;
    }

    // The doomed run CLOSED its own `running` marker instead of
    // stranding the card in `resolving`.
    const staleRecord = scopeWrites
      .map((raw) => { try { return JSON.parse(raw || '{}'); } catch { return {}; } })
      .find((scope) => scope.resolution && scope.resolution.status === 'stale');
    assert.ok(staleRecord, `expected a persisted stale record; writes: ${JSON.stringify(scopeWrites)}`);
    assert.equal(staleRecord.checked_at, undefined, 'a run that gave up learned nothing — checked_at is not restamped');
    assert.equal(staleRecord.can_list_catalog, undefined, 'the stale run wrote no key_scope FACT');

    // And the new credential was actually resolved, by exactly one
    // follow-up run whose result is what the caller's promise carries.
    assert.equal(result.status, 'win');
    assert.equal(result.chosen_host, 'https://newhome.example/v1');
    const finalScope = keyScopeOf('portkey-gateway-stale');
    assert.equal(finalScope.resolution.status, 'win');
    assert.deepEqual(finalScope.resolution.attempts.map((a) => a.host), ['https://newhome.example/v1']);
  });
});

test('a disabled row persists a PATCH without resolving; enabling it resolves', async () => {
  await withBrainDb(async () => {
    const created = await dispatch('/api/models/gateways/portkey', 'POST', {
      label: 'toggle', apiKey: 'unit-toggle-key', baseUrl: 'https://toggle.example/v1',
    });
    const gatewayId = created.body.provider.id;
    await settle(gatewayId);

    const disabled = await dispatch(`/api/models/gateways/portkey/${gatewayId}`, 'PATCH', { enabled: false });
    assert.equal(disabled.body.resolution_started, false);
    assert.equal(disabled.body.state, 'disabled');

    const calls = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => { calls.push(String(url)); return jsonResponse(403, WRONG_HOST); };
    try {
      // A credential PATCH on a DISABLED row still persists, still resolves nothing.
      const whileDisabled = await dispatch(`/api/models/gateways/portkey/${gatewayId}`, 'PATCH', { baseUrl: 'https://toggle2.example/v1' });
      assert.equal(whileDisabled.body.resolution_started, false);
      assert.equal(whileDisabled.body.state, 'disabled');
      assert.equal(brain.getModelProviderWithKey(gatewayId).base_url, 'https://toggle2.example/v1');
      assert.equal(calls.length, 0, 'a disabled gateway is never probed');
      // The probe route agrees.
      const check = await dispatch(`/api/models/gateways/portkey/${gatewayId}/probe`, 'POST', {});
      assert.deepEqual(check.body, { ok: true, gatewayId, state: 'disabled', resolution_started: false });
      assert.equal(calls.length, 0);

      const enabled = await dispatch(`/api/models/gateways/portkey/${gatewayId}`, 'PATCH', { enabled: true });
      assert.equal(enabled.body.resolution_started, true);
      assert.equal(enabled.body.state, 'resolving');
      await settle(gatewayId);
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.ok(calls.length > 0, 'enabling the row started a real resolution');
    assert.equal(keyScopeOf(gatewayId).resolution.reason, 'enable');
  });
});

test('create with a blank URL dedupes on the key fingerprint alone', async () => {
  await withBrainDb(async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => jsonResponse(403, WRONG_HOST);
    try {
      const first = await dispatch('/api/models/gateways/portkey', 'POST', {
        label: 'dedupe-a', apiKey: 'unit-blank-url-key', baseUrl: 'https://elsewhere.example/v1',
      });
      const firstId = first.body.provider.id;
      await settle(firstId);
      const rowsBefore = brain.listModelProviders().filter((row) => row.type === 'portkey_gateway').length;

      const second = await dispatch('/api/models/gateways/portkey', 'POST', {
        label: 'dedupe-b', apiKey: 'unit-blank-url-key',
      });
      assert.equal(second.body.deduped, true);
      assert.equal(second.body.gatewayId, firstId);
      await settle(firstId);

      const rowsAfter = brain.listModelProviders().filter((row) => row.type === 'portkey_gateway').length;
      assert.equal(rowsAfter, rowsBefore, 'no second row for the same credential');
      assert.equal(brain.getModelProviderWithKey(firstId).base_url, 'https://elsewhere.example/v1', 'the stored host is untouched');
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

test('GET …/:id/models returns exactly the registry rows of the linked integration', async () => {
  await withBrainDb(async () => {
    seedGateway('portkey-gateway-list', { baseUrl: 'https://list.example/v1', apiKey: 'list-key' });
    const rowId = seedIntegration({
      gatewayId: 'portkey-gateway-list',
      slug: 'anthropic-prod',
      models: ['claude-a', 'claude-b', 'claude-c'],
    });
    // A slug that belongs to a DIFFERENT gateway must not be reachable here.
    seedGateway('portkey-gateway-other', { baseUrl: 'https://other.example/v1', apiKey: 'other-key' });
    seedIntegration({ gatewayId: 'portkey-gateway-other', slug: 'openai-prod', type: 'openai', models: ['gpt-x'] });

    const res = await dispatch('/api/models/gateways/portkey/portkey-gateway-list/models?slug=anthropic-prod', 'GET');
    assert.equal(res.status, 200);
    assert.equal(res.body.slug, 'anthropic-prod');
    assert.equal(res.body.total, 3);
    assert.deepEqual(
      res.body.models.map((model) => model.model_id).sort(),
      brain.listModelsByProvider(rowId).map((model) => model.model_id).sort()
    );
    assert.equal(res.body.models[0].verification_status, 'live');

    const clamped = await dispatch('/api/models/gateways/portkey/portkey-gateway-list/models?slug=anthropic-prod&limit=9999', 'GET');
    assert.equal(clamped.body.models.length, 3);
    const clampedLow = await dispatch('/api/models/gateways/portkey/portkey-gateway-list/models?slug=anthropic-prod&limit=1', 'GET');
    assert.equal(clampedLow.body.models.length, 1);
    assert.equal(clampedLow.body.total, 3);

    const unlinked = await dispatch('/api/models/gateways/portkey/portkey-gateway-list/models?slug=openai-prod', 'GET');
    assert.equal(unlinked.status, 404);
    const unknownGateway = await dispatch('/api/models/gateways/portkey/portkey-gateway-nope/models?slug=anthropic-prod', 'GET');
    assert.equal(unknownGateway.status, 404);
  });
});

// Providers[] is the card's models list.
test('providers[] carries a display name, the count and a capped, sorted id preview', async () => {
  await withBrainDb(async () => {
    seedGateway('portkey-gateway-cards', { baseUrl: 'https://cards.example/v1', apiKey: 'cards-key' });
    const many = Array.from({ length: 20 }, (_, i) => `model-${String(i).padStart(2, '0')}`);
    seedIntegration({ gatewayId: 'portkey-gateway-cards', slug: 'anthropic-prod', models: many });

    const gateway = summaryFor('portkey-gateway-cards');
    assert.equal(gateway.host, 'cards.example');
    assert.equal(gateway.providers.length, 1);
    const group = gateway.providers[0];
    assert.equal(group.model_count, 20);
    assert.equal(group.models_preview.length, 12);
    assert.equal(group.truncated, true);
    assert.deepEqual(group.models_preview, many.slice(0, 12), 'sorted by id, capped at PORTKEY_CARD_MODELS_PREVIEW');
    assert.equal(group.slug, 'anthropic-prod');
    assert.equal(group.type, 'anthropic');
    // Same rows as integrations[] — one read, two projections.
    assert.equal(gateway.integrations[0].gateway_model_count, group.model_count);
  });
});

// A 033 seen by the sync hands the gateway to the resolver.
test('sync_033: a 033 during a sync starts one resolution for that gateway', async () => {
  const { syncPortkeyGateways } = require('../llm/portkey-sync');
  await withBrainDb(async () => {
    seedGateway('portkey-gateway-winner', { baseUrl: 'https://winner.example/v1', apiKey: 'winner-key' });
    seedGateway('portkey-gateway-033', { baseUrl: 'https://wrong.example/v1', apiKey: 'k-033' });

    const fetchFn = async (url) => {
      const u = String(url);
      if (u.includes('/providers')) return jsonResponse(200, { data: [], total: 0 });
      if (u.includes('wrong.example')) return jsonResponse(403, WRONG_HOST);
      return jsonResponse(200, CATALOG_OK);
    };

    const result = await syncPortkeyGateways({ brainApi: brain, gatewayId: 'portkey-gateway-033', fetchFn, now: new Date().toISOString() });
    assert.deepEqual(result.needs_resolution, ['portkey-gateway-033']);
    await settle('portkey-gateway-033');

    assert.equal(keyScopeOf('portkey-gateway-033').resolution.reason, 'sync_033');
    assert.equal(keyScopeOf('portkey-gateway-033').resolution.status, 'win');
    assert.equal(brain.getModelProviderWithKey('portkey-gateway-033').base_url, 'https://winner.example/v1');
  });
});

// The boot pass.
test('boot: unchecked and needs_data_plane_url rows resolve once at boot, nothing else does', async () => {
  const { startBootGatewayResolution } = require('../http/model-gateways');
  await withBrainDb(async () => {
    seedGateway('gw-unchecked', { baseUrl: 'https://unchecked.example/v1', apiKey: 'k1' });
    seedGateway('gw-needs-dp', { baseUrl: 'https://needsdp.example/v1', apiKey: 'k2' });
    brain.setKv('portkey_gateway:gw-needs-dp:needs_data_plane_url', '1');
    brain.setKv('portkey_gateway:gw-needs-dp:key_scope', JSON.stringify({ checked_at: new Date().toISOString() }));
    seedGateway('gw-off', { baseUrl: 'https://off.example/v1', apiKey: 'k3', enabled: 0 });
    seedGateway('gw-connected', { baseUrl: 'https://connected.example/v1', apiKey: 'k4' });
    brain.setKv('portkey_gateway:gw-connected:key_scope', JSON.stringify({ checked_at: new Date().toISOString(), can_list_providers: true, can_list_catalog: true }));
    seedIntegration({ gatewayId: 'gw-connected', slug: 'anthropic-prod', models: ['m1'] });

    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => jsonResponse(403, WRONG_HOST);
    let started;
    try {
      started = startBootGatewayResolution({ brainApi: brain });
      for (const id of started) await settle(id);
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.deepEqual(started.sort(), ['gw-needs-dp', 'gw-unchecked']);
    assert.equal(keyScopeOf('gw-unchecked').resolution.reason, 'boot');
    assert.equal(brain.getKv('portkey_gateway:gw-off:key_scope') || '', '', 'a disabled row is never resolved at boot');
    assert.equal(keyScopeOf('gw-connected').resolution, undefined, 'a connected row is not re-resolved at boot');
  });
});

// Self-heal: a persisted {status:'running'} marker with no job behind
// it — what a process that died mid-resolution leaves — is picked up by the
// boot pass. This is the ONLY recovery path; there is still no timer.
test('boot re-resolves a gateway stranded in a running resolution record', async () => {
  const { startBootGatewayResolution } = require('../http/model-gateways');
  await withBrainDb(async () => {
    seedGateway('gw-stranded', { baseUrl: 'https://stranded.example/v1', apiKey: 'k-stranded' });
    brain.setKv('portkey_gateway:gw-stranded:key_scope', JSON.stringify({
      checked_at: new Date().toISOString(),
      can_list_providers: true,
      can_list_catalog: true,
      resolution: { status: 'running', reason: 'patch', started_at: '2026-09-19T00:00:00.000Z' },
    }));
    assert.equal(summaryFor('gw-stranded').state, 'resolving', 'fixture: the card is stuck in resolving');

    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => (String(url).includes('/providers')
      ? jsonResponse(200, { data: [], total: 0 })
      : jsonResponse(200, CATALOG_OK));
    let started;
    try {
      started = startBootGatewayResolution({ brainApi: brain });
      for (const id of started) await settle(id);
    } finally {
      globalThis.fetch = realFetch;
    }

    assert.deepEqual(started, ['gw-stranded']);
    const resolution = keyScopeOf('gw-stranded').resolution;
    assert.equal(resolution.status, 'win');
    assert.equal(resolution.reason, 'boot');
    assert.notEqual(summaryFor('gw-stranded').state, 'resolving', 'the card is unstuck');
  });
});

// A 033 with no resolver registered must not be a silent dead end.
test('a 033 during a sync with no resolution starter registered warns once', async () => {
  const { syncPortkeyGateways, setResolutionStarter } = require('../llm/portkey-sync');
  const { startResolution: realStarter } = require('../llm/portkey-resolve');
  await withBrainDb(async () => {
    seedGateway('portkey-gateway-033', { baseUrl: 'https://wrong.example/v1', apiKey: 'k-033' });

    const fetchFn = async (url) => (String(url).includes('/providers')
      ? jsonResponse(200, { data: [], total: 0 })
      : jsonResponse(403, WRONG_HOST));

    const warnings = [];
    const realWarn = console.warn;
    console.warn = (...args) => { warnings.push(args.join(' ')); };
    try {
      setResolutionStarter(null);
      await syncPortkeyGateways({ brainApi: brain, gatewayId: 'portkey-gateway-033', fetchFn, now: new Date().toISOString() });
    } finally {
      console.warn = realWarn;
      setResolutionStarter(realStarter);
    }

    const matching = warnings.filter((line) => line.includes('[portkey-sync] 033 seen but no resolution starter registered'));
    assert.equal(matching.length, 1, `expected exactly one warning; got ${JSON.stringify(warnings)}`);
    assert.ok(matching[0].includes('gateway=portkey-gateway-033'));
    assert.equal(matching[0].includes('k-033'), false, 'a warning never carries key material');
    // The kv flag is still the record of fact, resolver or no resolver.
    assert.equal(brain.getKv('portkey_gateway:portkey-gateway-033:needs_data_plane_url'), '1');
  });
});

// A credential PATCH landing while a resolution is in
// flight must not blank that run's {status:'running'} marker.
test('a PATCH during an in-flight resolution keeps the card in resolving', async () => {
  await withBrainDb(async () => {
    const created = await dispatch('/api/models/gateways/portkey', 'POST', {
      label: 'concurrent', apiKey: 'unit-concurrent-key', baseUrl: 'https://concurrent.example/v1',
    });
    const gatewayId = created.body.provider.id;
    await settle(gatewayId);

    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      await gate;
      return String(url).includes('/providers') ? jsonResponse(200, { data: [], total: 0 }) : jsonResponse(200, CATALOG_OK);
    };
    try {
      await dispatch(`/api/models/gateways/portkey/${gatewayId}`, 'PATCH', { baseUrl: 'https://concurrent2.example/v1' });
      assert.equal(summaryFor(gatewayId).state, 'resolving');
      // A second credential PATCH lands while that run is still blocked.
      const second = await dispatch(`/api/models/gateways/portkey/${gatewayId}`, 'PATCH', { apiKey: 'unit-concurrent-key-2' });
      assert.equal(second.body.state, 'resolving');
      assert.equal(summaryFor(gatewayId).state, 'resolving', 'the running marker survived the key_scope blanking');
      assert.equal(keyScopeOf(gatewayId).can_list_catalog, undefined, 'the stale credential FACTS are gone');
      release();
      await settle(gatewayId);
    } finally {
      release();
      globalThis.fetch = realFetch;
    }

    // The second PATCH changed the credential under the run, so exactly
    // one follow-up resolved the NEW key.
    const resolution = keyScopeOf(gatewayId).resolution;
    assert.equal(resolution.status, 'win');
    assert.equal(brain.getModelProviderWithKey(gatewayId).api_key_encrypted, 'unit-concurrent-key-2');
  });
});
