'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { buildPhoneAccessHealth, taskProfiles, tunnelPaceNote, tunnelUnaccountedNote } = require('../lib/phone-access-health');
const { createPhoneAccessHealthRuntime } = require('../lib/phone-access-health-runtime');

test('verified Microsoft owner health does not claim phone passkey or push authority', () => {
  const health = buildPhoneAccessHealth({
    auth: {
      authenticated: true,
      isLoopback: false,
      source: 'microsoft-owner-session',
      principal: { kind: 'owner' },
      ownerSessionId: 'owner-session-fixture',
      ownerGeneration: 7,
      deviceId: 'owner:fixture',
      scopes: ['read', 'respond'],
      stepUpFresh: false,
    },
    remote: { ok: true, configured: true, connected: false, relay: { status: 'local_ready' }, capabilities: {} },
    push: { settings: { enabled: false }, subscriptions: [] },
    origin: 'https://ctm.example.test',
    nowMs: 2000,
  });

  const authSection = health.sections.find((section) => section.id === 'auth');
  assert.equal(authSection.status, 'owner_verified');
  assert.equal(authSection.level, 'ok');
  assert.equal(authSection.title, 'Microsoft owner verified');
  assert.match(authSection.message, /Microsoft owner access/);
  assert.doesNotMatch(authSection.message, /phone passkey/i);
  assert.equal(authSection.meta.source, 'microsoft-owner-session');
  assert.deepEqual(authSection.meta.scopes, ['read', 'respond']);
  assert.equal(authSection.meta.principal.kind, 'owner');
  assert.equal(authSection.meta.owner_generation, 7);
  assert.equal(health.auth.principal.kind, 'owner');
  assert.equal(health.auth.owner_generation, 7);
  assert.equal(health.auth.step_up_fresh, false);
  assert.equal(health.auth.device_id, null);
  assert.equal(health.passkey_origin, null);
  assert.equal(health.push.status, 'owner_unsupported');
  assert.equal(health.push.level, 'ok');
  assert.equal(health.push.meta.supported, false);
  assert.equal(health.push.meta.reason, 'owner_push_unsupported');
  assert.equal(health.push.meta.subscription_count, 0);
  assert.equal(health.push.action, undefined);
  assert.deepEqual(health.actions, []);
});

test('phone health runtime does not access device stores for a verified owner', async () => {
  const calls = [];
  const runtime = createPhoneAccessHealthRuntime({
    getDb: () => { calls.push('getDb'); return {}; },
    publicAuthContext: () => ({
      authenticated: true,
      isLoopback: false,
      source: 'microsoft-owner-session',
      principal: { kind: 'owner' },
      ownerSessionId: 'owner-session-fixture',
      ownerGeneration: 7,
      deviceId: 'owner:fixture',
      scopes: ['read', 'respond'],
      stepUpFresh: false,
    }),
    remoteStatus: async () => ({ ok: true }),
    connectionHealth: async () => ({ methods: [] }),
    readCredentials: async () => { calls.push('credentials'); return []; },
    pushStore: {
      ensureMobilePushSchema: () => calls.push('ensure'),
      getPushSettings: () => { calls.push('settings'); return null; },
      listDeviceSubscriptions: () => { calls.push('subscriptions'); return []; },
    },
    requestOrigin: () => 'https://ctm.example.test',
    buildHealth: (input) => input,
    now: () => 3000,
  });
  const healthInput = await runtime({ ctmAuth: { marker: 'verified-by-server' } });

  assert.deepEqual(calls, []);
  assert.deepEqual(healthInput.push, { settings: null, subscriptions: [] });
  assert.equal(healthInput.auth.principal.kind, 'owner');
  assert.equal(healthInput.nowMs, 3000);
});

test('phone health runtime reads existing credential and push projections only for a paired device token', async () => {
  const calls = [];
  const remoteSnapshot = { ok: true, current_origin: 'https://ctm.example.test' };
  const runtime = createPhoneAccessHealthRuntime({
    getDb: () => { calls.push('getDb'); return { marker: 'db' }; },
    publicAuthContext: () => ({
      authenticated: true,
      isLoopback: false,
      source: 'device-token',
      deviceId: 'device-1',
      scopes: ['read', 'respond'],
      stepUpFresh: true,
    }),
    remoteStatus: async () => remoteSnapshot,
    connectionHealth: async () => ({ methods: [] }),
    readCredentials: async (deviceId) => {
      calls.push(`credentials:${deviceId}`);
      return [{ origin: 'https://ctm.example.test' }, { origin: 'https://ctm.example.test' }];
    },
    pushStore: {
      ensureMobilePushSchema: (db) => { assert.equal(db.marker, 'db'); calls.push('ensure'); },
      getPushSettings: (db, deviceId) => { assert.equal(db.marker, 'db'); calls.push(`settings:${deviceId}`); return { enabled: true }; },
      listDeviceSubscriptions: (db, deviceId) => { assert.equal(db.marker, 'db'); calls.push(`subscriptions:${deviceId}`); return [{ id: 'subscription-1' }]; },
    },
    requestOrigin: () => 'https://ctm.example.test',
    buildHealth: (input) => input,
    now: () => 4000,
  });
  const healthInput = await runtime({ ctmAuth: { marker: 'device-token' } });

  assert.deepEqual(calls, ['credentials:device-1', 'getDb', 'ensure', 'settings:device-1', 'subscriptions:device-1']);
  assert.deepEqual(healthInput.auth.credentialOrigins, ['https://ctm.example.test']);
  assert.equal(healthInput.auth.originRegistered, true);
  assert.deepEqual(healthInput.push, {
    settings: { enabled: true },
    subscriptions: [{ id: 'subscription-1' }],
  });
  assert.deepEqual(healthInput.remote.connection_health, { methods: [] });
  assert.equal(Object.hasOwn(remoteSnapshot, 'connection_health'), false);
  assert.equal(healthInput.nowMs, 4000);
});

test('phone health runtime skips device stores for loopback and bounds push read errors', async () => {
  const calls = [];
  const makeRuntime = (auth, throwPushError = false) => createPhoneAccessHealthRuntime({
    getDb: () => { calls.push('getDb'); return {}; },
    publicAuthContext: () => auth,
    remoteStatus: async () => ({}),
    connectionHealth: async () => null,
    readCredentials: async () => { calls.push('credentials'); return []; },
    pushStore: {
      ensureMobilePushSchema: () => calls.push('ensure'),
      getPushSettings: () => {
        calls.push('settings');
        if (throwPushError) throw new Error('SQL /private/db.sqlite credential=secret');
        return null;
      },
      listDeviceSubscriptions: () => { calls.push('subscriptions'); return []; },
    },
    requestOrigin: () => '',
    buildHealth: (input) => input,
  });

  await makeRuntime({ authenticated: true, isLoopback: true, source: 'device-token', deviceId: 'synthetic-device' })({});
  assert.deepEqual(calls, []);

  const failedPush = await makeRuntime({
    authenticated: true,
    isLoopback: false,
    source: 'device-token',
    deviceId: 'device-1',
  }, true)({});
  assert.deepEqual(calls, ['credentials', 'getDb', 'ensure', 'settings']);
  assert.deepEqual(failedPush.push, {
    settings: null,
    subscriptions: [],
    error: 'push_status_unavailable',
  });
  assert.equal(JSON.stringify(failedPush.push).includes('/private/db.sqlite'), false);
  assert.equal(JSON.stringify(failedPush.push).includes('secret'), false);
});

test('owner-shaped auth that fails owner verification is not projected as verified', () => {
  const health = buildPhoneAccessHealth({
    auth: {
      authenticated: true,
      isLoopback: false,
      source: 'microsoft-owner-session',
      principal: { kind: 'owner' },
      ownerSessionId: '',
      ownerGeneration: 7,
      deviceId: 'owner:fixture',
      scopes: ['read'],
    },
  });
  const authSection = health.sections.find((section) => section.id === 'auth');

  assert.notEqual(authSection.status, 'owner_verified');
  assert.equal(health.auth.principal, undefined);
});

test('phone access health blocks unpaired remote phones', () => {
  const health = buildPhoneAccessHealth({
    auth: {
      authenticated: false,
      source: 'missing-token',
      scopes: [],
    },
    remote: { ok: true, configured: true, connected: false, relay: { status: 'local_ready' }, capabilities: {} },
    origin: 'https://ctm.example.test',
    nowMs: 1000,
  });

  assert.equal(health.level, 'error');
  assert.equal(health.state, 'blocked');
  assert.equal(health.sections[0].status, 'missing');
  assert.equal(health.actions[0].href, '/m/claim');
});

// The concern these two tests answer: whether an owner on a correctly set-up phone URL
// ever sees the red bar. They drive `buildPhoneAccessHealth` with the
// shapes production actually produces, from the code that builds them:
//   - `remote.connection_health` is attached at lib/phone-access-health-runtime.js:18
//     (`remote.connection_health = await connectionHealth();`).
//   - `getConnectionHealth()` (lib/connection-health.js) emits `methods[]` records via `_rec`
//     (lib/connection-health.js:75) whose `pairable` comes from `_microsoftPairability` /
//     `_tailscalePairability`, and whose `origin_reachable` is annotated by `_annotateReachability`
//     (lib/connection-health.js:596-610, `true` = the Mac fetched this origin's manifest).
//   - `directSection` (lib/phone-access-health.js:167-190) checks the record matching the phone's
//     origin: verified = `pairable === true && origin_reachable !== false`.
const HEALTHY_PHONE_ORIGIN = 'https://7k2q-1a2b3c4d-9012.devtunnels.ms';

function pairedDeviceInput(overrides = {}) {
  return {
    auth: {
      authenticated: true, isLoopback: false, deviceId: 'device-fixture', tokenLabel: 'Owner iPhone',
      source: 'device-token', scopes: ['read', 'respond', 'create'], stepUpFresh: true,
      credentialOrigins: [HEALTHY_PHONE_ORIGIN], originRegistered: true,
    },
    remote: {
      ok: true, configured: true, connected: true,
      relay: { connected: false, status: 'local_ready' }, capabilities: {},
      connection_health: {
        ok: true, recommended: 'microsoft', recommended_origin: HEALTHY_PHONE_ORIGIN,
        methods: [{
          method: 'microsoft', state: 'ok', detail: 'Tunnel running in CTM-authenticated mode.',
          origin: HEALTHY_PHONE_ORIGIN, pairable: true, origin_reachable: true, pairing_block_reason: '',
        }],
      },
    },
    push: { settings: { enabled: false }, subscriptions: [] },
    origin: HEALTHY_PHONE_ORIGIN,
    nowMs: 1000,
    ...overrides,
  };
}

test('(i) a correctly set-up phone URL raises NO direct_browser blocker and no "Phone access blocked" bar', () => {
  const health = buildPhoneAccessHealth(pairedDeviceInput());
  // The section itself is healthy, and it is not a blocking section at all.
  assert.equal(health.direct_browser.level, 'ok');
  assert.equal(health.direct_browser.status, 'available');
  assert.equal(health.direct_browser.title, 'Direct browser access ready');
  assert.equal(health.direct_browser.message, 'This CTM phone URL has passed its connection checks.');
  assert.deepEqual(health.blocking_sections, []);
  assert.equal(health.can_act_now, true);
  // The strip renders `health.title`, so this is the line the owner sees: no bar, no block.
  assert.equal(health.level, 'ok');
  assert.equal(health.title, 'Phone ready');
  assert.doesNotMatch(health.title, /Phone access blocked/);
});

test('(ii) the loopback http dev origin is what raises the bar, and its strip title is short and actionable', () => {
  // The dev setup this scenario mirrors: the phone loaded http://127.0.0.1:4620, a loopback
  // http origin that can never carry a verified phone URL (`getConnectionHealth` only declares
  // pairable origins over https — lib/connection-health.js:731 rejects a non-https declared
  // origin), so connection-health has no record for it and direct_browser blocks.
  const health = buildPhoneAccessHealth({
    auth: { authenticated: true, isLoopback: true },
    origin: 'http://127.0.0.1:4620',
    remote: { connection_health: { methods: [], recommended_origin: '' } },
  });
  assert.equal(health.direct_browser.level, 'error');
  assert.equal(health.direct_browser.status, 'unavailable');
  assert.equal(health.direct_browser.title, 'Phone URL not verified');
  assert.deepEqual(health.blocking_sections.map((section) => section.id), ['direct_browser']);
  assert.equal(health.can_act_now, false);

  // (b) the strip line must fit one 44 px line at 390 px, so it is a SHORT label, not the sentence.
  assert.equal(health.title, 'Phone URL not verified');
  assert.ok(health.title.length <= 32, `strip title fits the line: ${health.title.length} <= 32`);
  assert.doesNotMatch(health.title, /Phone access blocked/);
  assert.doesNotMatch(health.title, /: /, 'the strip is a label, not "<label>: <sentence>"');

  // (a) the DETAILS message says what to do, naming the one control that runs the check.
  assert.match(health.message, /^Open Setup → Access on your computer and run the Phone URL check\./);
  assert.match(health.message, /No phone URL has passed its connection and certificate checks yet\.$/);
  assert.match(health.direct_browser.message, /^Open Setup → Access on your computer and run the Phone URL check\./);
  // The fix is on the computer, so no phone-side action is offered (only the footer "Open access
  // details"), and no invented route is added.
  assert.equal(health.direct_browser.action, undefined);
});

test('a non-error blocker and a ready phone keep their existing titles', () => {
  // An unpaired phone keeps its OWN message (the instruction) but gets the same short strip title.
  const unpaired = buildPhoneAccessHealth({
    auth: { authenticated: false, source: 'missing-token', scopes: [] },
    origin: 'https://ctm.example.test',
    remote: { connection_health: { methods: [], recommended_origin: '' } },
  });
  assert.equal(unpaired.title, 'Phone not paired');
  assert.ok(unpaired.title.length <= 32);
  const authSection = unpaired.blocking_sections.find((section) => section.id === 'auth');
  assert.equal(authSection.message, 'Pair this origin from the Mac before controlling CTM.');
  assert.equal(authSection.action.href, '/m/claim');

  // No blocking section at all is unchanged: the title is the plain readiness line.
  const ready = buildPhoneAccessHealth({
    auth: { authenticated: true, isLoopback: true },
    origin: 'https://ctm.example.test',
    remote: {},
  });
  assert.equal(ready.level, 'ok');
  assert.equal(ready.title, 'Phone ready');
});

test('phone access health separates direct browser access from local-only relay', () => {
  const health = buildPhoneAccessHealth({
    auth: {
      authenticated: true,
      isLoopback: false,
      deviceId: 'device-1',
      tokenLabel: 'Owner iPhone',
      source: 'device-token',
      scopes: ['read', 'respond', 'create'],
      stepUpFresh: true,
      credentialOrigins: ['https://ctm.example.test'],
      originRegistered: true,
    },
    remote: {
      ok: true,
      configured: true,
      connected: false,
      relay: { connected: false, status: 'local_ready', mobile_url: 'https://m.memda.test' },
      capabilities: { hosted_pairing: false },
    },
    push: {
      settings: { enabled: true },
      subscriptions: [{
        id: 'push-1',
        disabled_at: null,
        failure_count: 0,
        last_delivery: 1234,
      }],
    },
    origin: 'https://ctm.example.test',
    nowMs: 2000,
  });

  assert.equal(health.level, 'ok');
  assert.equal(health.state, 'ready');
  assert.equal(health.can_act_now, true);
  assert.equal(health.diagnostic_level, 'warning');
  assert.equal(health.title, 'Phone ready');
  assert.deepEqual(health.blocking_sections, []);
  assert.equal(health.degraded_enhancements.some((section) => section.id === 'memda_relay'), true);
  assert.equal(health.direct_browser.status, 'available');
  assert.equal(health.relay.status, 'local_ready');
  assert.equal(health.passkey_origin.status, 'registered');
  assert.match(health.relay.message, /direct CTM URL/);
  assert.equal(health.canActNow, true);
  assert.deepEqual(health.blockingReasons, []);
  assert.equal(health.degradedEnhancements.some((section) => section.id === 'memda_relay'), true);
  assert.equal(health.pushEligibility.state, 'enabled');
  assert.equal(health.push.status, 'enabled');
  assert.deepEqual(health.auth.task_profiles, ['Monitor', 'Reply', 'Resume sessions', 'Approve prompts']);
});

test('phone access health surfaces canonical origin separately from the current browser origin', () => {
  const health = buildPhoneAccessHealth({
    auth: {
      authenticated: true,
      isLoopback: false,
      deviceId: 'device-1',
      source: 'device-token',
      scopes: ['read', 'respond'],
      credentialOrigins: ['https://ctm.example.test'],
    },
    remote: {
      ok: true,
      configured: true,
      connected: false,
      current_origin: 'https://rotating.usw2.devtunnels.ms',
      canonicalOrigin: {
        origin: 'https://ctm.example.test',
        source: 'canonical_env',
        stable: true,
        warnings: ['current_origin_differs_from_canonical'],
      },
      relay: { connected: false, status: 'local_ready' },
      capabilities: { hosted_pairing: false },
    },
    origin: 'https://rotating.usw2.devtunnels.ms',
  });

  assert.equal(health.canonical_origin, 'https://ctm.example.test');
  assert.equal(health.origin_stability.stable, true);
  assert.equal(health.direct_browser.meta.origin, 'https://ctm.example.test');
  assert.equal(health.direct_browser.meta.current_origin, 'https://rotating.usw2.devtunnels.ms');
  assert.match(health.direct_browser.message, /stable CTM phone URL/);
});

test('phone access health does not treat canonical string payloads as stable without stability metadata', () => {
  const health = buildPhoneAccessHealth({
    auth: {
      authenticated: true,
      isLoopback: false,
      deviceId: 'device-1',
      source: 'device-token',
      scopes: ['read', 'respond'],
    },
    remote: {
      current_origin: 'https://rotating.usw2.devtunnels.ms',
      canonical_origin: 'https://rotating.usw2.devtunnels.ms',
      origin_stability: {
        stable: false,
        source: 'current_ephemeral_origin',
        warnings: ['canonical_origin_not_stable'],
      },
      relay: { connected: false, status: 'local_ready' },
      capabilities: { hosted_pairing: false },
    },
  });

  assert.equal(health.canonical_origin, 'https://rotating.usw2.devtunnels.ms');
  assert.equal(health.origin_stability.stable, false);
  assert.equal(health.direct_browser.meta.origin_stable, false);
  assert.equal(health.direct_browser.meta.origin_source, 'current_ephemeral_origin');
});

test('phone access health treats disabled push as optional when direct access is ready', () => {
  const health = buildPhoneAccessHealth({
    auth: {
      authenticated: true,
      isLoopback: false,
      deviceId: 'device-1',
      source: 'device-token',
      scopes: ['read', 'respond'],
      stepUpFresh: true,
      credentialOrigins: ['https://ctm.example.test'],
    },
    remote: { ok: true, configured: true, connected: true, relay: { connected: true }, capabilities: { hosted_pairing: true } },
    push: {
      settings: { enabled: false },
      subscriptions: [],
    },
    origin: 'https://ctm.example.test',
  });

  assert.equal(health.level, 'ok');
  assert.equal(health.diagnostic_level, 'warning');
  assert.equal(health.can_act_now, true);
  assert.equal(health.push.status, 'disabled');
  assert.equal(health.degraded_enhancements.some((section) => section.id === 'push'), true);
});

test('phone access health warns when passkey is tied to another origin', () => {
  const health = buildPhoneAccessHealth({
    auth: {
      authenticated: true,
      isLoopback: false,
      deviceId: 'device-1',
      source: 'device-token',
      scopes: ['read', 'respond'],
      credentialOrigins: ['https://old.example.test'],
    },
    remote: { ok: true, configured: true, connected: true, relay: { connected: true }, capabilities: { hosted_pairing: true } },
    push: {
      settings: { enabled: true },
      subscriptions: [{ id: 'push-1', disabled_at: null, failure_count: 0 }],
    },
    origin: 'https://ctm.example.test',
  });

  assert.equal(health.passkey_origin.status, 'origin_mismatch');
  assert.equal(health.actions.some((action) => action.id === 'register-passkey'), true);
});

test('phone access health includes push failure evidence', () => {
  const health = buildPhoneAccessHealth({
    auth: {
      authenticated: true,
      isLoopback: false,
      deviceId: 'device-1',
      source: 'device-token',
      scopes: ['read', 'respond'],
      stepUpFresh: true,
      credentialOrigins: ['https://ctm.example.test'],
    },
    remote: { ok: true, configured: true, connected: true, relay: { connected: true }, capabilities: { hosted_pairing: true } },
    push: {
      settings: { enabled: true },
      subscriptions: [{
        id: 'push-1',
        disabled_at: null,
        failure_count: 2,
        last_failure: 3000,
        last_failure_reason: 'HTTP 410',
      }],
    },
    origin: 'https://ctm.example.test',
    nowMs: 4000,
  });

  assert.equal(health.push.status, 'failing');
  assert.equal(health.push.meta.last_failure, 3000);
  assert.equal(health.push.meta.last_failure_reason, 'HTTP 410');
  assert.match(health.push.message, /HTTP 410/);
});

test('task profile labels collapse admin into user-facing jobs', () => {
  assert.deepEqual(taskProfiles(['admin']), ['Monitor', 'Reply', 'Resume sessions', 'Approve prompts', 'Admin']);
  assert.deepEqual(taskProfiles(['read']), ['Monitor']);
});

test('a configured canonical URL is not ready when its connection check fails', () => {
  const health = buildPhoneAccessHealth({
    auth: { authenticated: true, isLoopback: true },
    origin: 'http://localhost:4515',
    remote: {
      canonical_origin: { origin: 'https://broken.tail.test', stable: true },
      connection_health: { methods: [{
        method: 'tailscale', origin: 'https://broken.tail.test/m/', state: 'expired',
        pairable: false, pairing_block_reason: 'certificate_expired', detail: 'HTTPS certificate expired.',
      }], recommended_origin: '' },
    },
  });
  assert.equal(health.direct_browser.level, 'error');
  assert.equal(health.direct_browser.status, 'unavailable');
  assert.equal(health.can_act_now, false);
  assert.match(health.direct_browser.message, /expired/);
});

test('phone readiness uses the verified tunnel instead of an expired canonical URL', () => {
  const tunnel = 'https://phone.usw2.devtunnels.ms';
  const health = buildPhoneAccessHealth({
    auth: { authenticated: true, isLoopback: true },
    origin: 'http://localhost:4515',
    remote: {
      canonical_origin: { origin: 'https://broken.tail.test', stable: true },
      connection_health: { recommended_origin: tunnel + '/m/', methods: [{
        method: 'microsoft', origin: tunnel + '/m/', state: 'ok', pairable: true, origin_reachable: true,
      }] },
    },
  });
  assert.equal(health.direct_browser.level, 'ok');
  assert.equal(health.direct_browser.meta.origin, tunnel);
  assert.equal(health.direct_browser.meta.origin_stable, false);
});

// Execute the actual setup functions so a configured canonical URL cannot bypass health.
function setupPhoneContext(pairable) {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'setup.js'), 'utf8');
  function extract(name) {
    const start = source.indexOf(`function ${name}(`);
    assert.ok(start >= 0);
    let depth = 0;
    for (let index = source.indexOf('{', start); index < source.length; index++) {
      if (source[index] === '{') depth++;
      if (source[index] === '}' && --depth === 0) return source.slice(start, index + 1);
    }
    throw new Error(`Unterminated setup function: ${name}`);
  }
  const elements = { 'setup-device-pair-btn': {}, 'setup-device-origin': {} };
  const context = {
    _selectedPhoneAccessMethod: 'microsoft', _phoneAccessMethodTouched: false,
    _canonicalPhoneOrigin: () => 'https://expired.tail.test',
    _healthByMethod: { microsoft: { pairable, origin: 'https://phone.usw2.devtunnels.ms/m/' } },
    _originFromUrl: value => { try { return new URL(value).origin; } catch { return ''; } },
    _microsoftTunnelReady: () => true,
    _deviceClaimVisible: () => false, _hideDeviceClaim: () => {},
    _setDeviceScopeStatus: () => {}, _selectedDeviceScopes: () => [], _scopeListText: () => '',
    document: { getElementById: id => elements[id] || null },
    _renderAccessMethodSelection: () => {}, _renderAccessHealthAlert: () => {},
    _renderTunnelEgressLine: () => {},
    _renderMicrosoftAccountUsageLine: () => {},
    _renderTunnelHostHeaderLine: () => {}, // this line is rendered by its own helper (tested separately)
    _renderTunnelPaceLine: () => {},
    _renderTunnelUnaccountedLine: () => {},
    _brokenConnectionToastState: new Set(), _activeDeviceClaim: null, _isBrokenHealth: () => false,
  };
  vm.runInNewContext(extract('_preferredPhoneOrigin') + '\n' + extract('_renderDeviceClaimAction') + '\n' + extract('_renderConnectionHealth'), context);
  return { context, elements };
}

test('Microsoft selection never substitutes an unverified saved Tailscale URL', () => {
  const { context } = setupPhoneContext(true);
  assert.equal(context._preferredPhoneOrigin({}, 'microsoft'), 'https://phone.usw2.devtunnels.ms');
});

test('an unverified Microsoft connection produces no phone URL and disables pairing', () => {
  const { context, elements } = setupPhoneContext(false);
  assert.equal(context._preferredPhoneOrigin({}, 'microsoft'), '');
  context._renderDeviceClaimAction({});
  assert.equal(elements['setup-device-pair-btn'].disabled, true);
  assert.equal(elements['setup-device-origin'].disabled, true);
});

test('a health refresh updates the recommended phone URL and pairing control', () => {
  const { context } = setupPhoneContext(true);
  context._lastNetworkSettings = {};
  let refreshes = 0;
  context._applySelectedPhoneOrigin = () => { refreshes++; };
  context._renderConnectionHealth({ methods: [] });
  assert.equal(refreshes, 1);
});

// --- tunnel_quota section -------------------------------------------------------------------

const QUOTA_BYTES = 5 * 1024 * 1024 * 1024; // 5368709120

function healthWithTunnel({ block = null, egress = null, account = null, paceNote = '', unaccounted = null, origin = 'https://ctm.example.test' } = {}) {
  const isTunnel = /\.devtunnels\.ms$/.test(new URL(origin).hostname);
  // The connection-health fixture models BOTH transports: the blocked tunnel method and,
  // for a phone on another transport, a pairable method on that phone's own origin.
  const methods = [{ method: 'microsoft', state: block ? 'blocked' : 'ok', origin: 'https://ctmtest-3456.usw2.devtunnels.ms/m/', pairable: !block, pairing_block_reason: '' }];
  if (!isTunnel) {
    methods.push({ method: 'tailscale', state: 'ok', origin: `${origin}/m/`, pairable: true, pairing_block_reason: '' });
  }
  return buildPhoneAccessHealth({
    auth: {
      authenticated: true,
      isLoopback: false,
      deviceId: 'device-1',
      source: 'device-token',
      scopes: ['read', 'respond'],
      stepUpFresh: true,
      credentialOrigins: [origin],
      originRegistered: true,
    },
    remote: {
      ok: true,
      configured: true,
      connected: false,
      relay: { connected: false, status: 'local_ready', mobile_url: '' },
      capabilities: { hosted_pairing: false },
      connection_health: {
        methods,
        recommended_origin: isTunnel ? (block ? '' : `${origin}/m/`) : `${origin}/m/`,
        tunnel_block: block,
        tunnel_egress: egress,
        tunnel_account_usage: account,
        // Server-built truth lines + the reconciliation finding.
        tunnel_egress_pace_note: paceNote,
        tunnel_egress_unaccounted: unaccounted,
        tunnel_egress_unaccounted_note: tunnelUnaccountedNote(unaccounted),
      },
    },
    push: { settings: { enabled: true }, subscriptions: [{ id: 'push-1', disabled_at: null, failure_count: 0 }] },
    origin,
  });
}

test('a blocked tunnel is an error, blocking, and carries the exact blocked detail', () => {
  const blockedUntil = '2026-10-16T03:37:58.000Z';
  const health = healthWithTunnel({
    origin: 'https://ctmtest-3456.usw2.devtunnels.ms',
    block: { kind: 'account_quota', blocked_until: blockedUntil },
    egress: { period_start: '2026-10-01T00:00:00.000Z', period_bytes: 700 * 1024 * 1024, period_requests: 42, by_class: {}, quota_bytes: QUOTA_BYTES },
  });
  const section = health.sections.find((s) => s.id === 'tunnel_quota');
  assert.ok(section, 'the tunnel_quota section is present while blocked');
  assert.equal(section.level, 'error');
  assert.equal(section.label, 'Tunnel data');
  assert.equal(section.detail,
    `Microsoft Dev Tunnels is refusing this tunnel until ${blockedUntil} (HTTP 429). Tunnel data this month: 700 MB of 5 GB.`);
  assert.equal(section.message, section.detail, 'the generic phone renderer shows the same text');
  assert.equal(health.blocking_sections.some((s) => s.id === 'tunnel_quota'), true, 'a phone ON the tunnel is cut off by the block');
  assert.equal(health.can_act_now, false);
  assert.equal(health.state, 'blocked');
});

test('the same block is only a warning for a phone on another transport', () => {
  const blockedUntil = '2026-10-16T03:37:58.000Z';
  // A Tailscale phone: Microsoft's tunnel is blocked, but THIS phone still has service.
  const health = healthWithTunnel({
    origin: 'https://example-host.tail0000.ts.net:3456',
    block: { kind: 'account_quota', blocked_until: blockedUntil },
    egress: { period_start: '2026-10-01T00:00:00.000Z', period_bytes: 700 * 1024 * 1024, period_requests: 42, by_class: {}, quota_bytes: QUOTA_BYTES },
  });
  const section = health.sections.find((s) => s.id === 'tunnel_quota');
  assert.ok(section, 'the section is still shown — the tunnel is part of this CTM\'s access story');
  assert.equal(section.level, 'warning', 'NOT an error: this phone\'s transport is not the blocked tunnel');
  assert.equal(section.status, 'blocked_other_transport');
  assert.equal(section.detail,
    `Microsoft Dev Tunnels is refusing this tunnel until ${blockedUntil} (HTTP 429). Tunnel data this month: 700 MB of 5 GB.`,
    'same detail text as the tunnel-origin phone');
  assert.equal(health.blocking_sections.some((s) => s.id === 'tunnel_quota'), false, 'blocked_other_transport does NOT block');
  assert.equal(health.can_act_now, true, 'the phone can still act over its own transport');
  assert.equal(health.state, 'ready');
  assert.equal(health.degraded_enhancements.some((s) => s.id === 'tunnel_quota'), true);
});

test('85% of the quota is a warning that does not block', () => {
  const health = healthWithTunnel({
    egress: { period_start: '2026-10-01T00:00:00.000Z', period_bytes: 0.85 * QUOTA_BYTES, period_requests: 900, by_class: {}, quota_bytes: QUOTA_BYTES },
  });
  const section = health.sections.find((s) => s.id === 'tunnel_quota');
  assert.ok(section);
  assert.equal(section.level, 'warning');
  assert.equal(section.detail, 'Tunnel data this month: 4.3 GB of 5 GB.');
  assert.equal(health.blocking_sections.some((s) => s.id === 'tunnel_quota'), false, 'near-quota is NOT blocking');
  assert.equal(health.can_act_now, true);
  assert.equal(health.state, 'ready');
  assert.equal(health.degraded_enhancements.some((s) => s.id === 'tunnel_quota'), true);
});

test('10% of the quota is ok and not blocking', () => {
  const health = healthWithTunnel({
    egress: { period_start: '2026-10-01T00:00:00.000Z', period_bytes: 512 * 1024 * 1024, period_requests: 12, by_class: {}, quota_bytes: QUOTA_BYTES },
  });
  const section = health.sections.find((s) => s.id === 'tunnel_quota');
  assert.ok(section);
  assert.equal(section.level, 'ok');
  assert.equal(section.detail, 'Tunnel data this month: 512 MB of 5 GB.');
  assert.equal(health.blocking_sections.some((s) => s.id === 'tunnel_quota'), false);
  assert.equal(health.state, 'ready');
});

test('no egress data and no block omits the tunnel_quota section entirely', () => {
  const health = healthWithTunnel({ egress: null });
  assert.equal(health.sections.some((s) => s.id === 'tunnel_quota'), false);
  assert.equal(health.blocking_sections.some((s) => s.id === 'tunnel_quota'), false);
});

// --- Microsoft's OWN account meter on the phone ----------

function accountUsage(percent, resets_at = '2026-10-16T03:37:58.000Z') {
  return { percent, used_text: '5.0 GB', limit_text: '5.0 GB', resets_at, checked_at: '2026-10-12T05:00:00.000Z', warn: percent >= 80 };
}

test('an 85% account meter shows the account line at warning level, non-blocking', () => {
  const health = healthWithTunnel({
    egress: { period_start: '2026-10-01T00:00:00.000Z', period_bytes: 700 * 1024 * 1024, period_requests: 42, by_class: {}, quota_bytes: QUOTA_BYTES },
    account: accountUsage(85),
  });
  const section = health.sections.find((s) => s.id === 'tunnel_quota');
  assert.ok(section);
  assert.equal(section.level, 'warning', 'the meter crossing 80% is a non-blocking warning');
  assert.equal(section.meta.account_percent, 85);
  assert.equal(section.meta.account_resets_at, '2026-10-16T03:37:58.000Z');
  assert.equal(section.meta.account_warn, true);
  assert.equal(health.blocking_sections.some((s) => s.id === 'tunnel_quota'), false, 'never blocking');
  assert.equal(health.can_act_now, true);
  assert.equal(health.state, 'ready');
  assert.ok(section.detail.includes('Microsoft account: 5.0 GB of 5.0 GB used (85%).'), 'the account line is in the detail');
  assert.ok(section.message.includes('Microsoft account:'), 'the message mirrors the detail');
});

test('a 50% account meter shows a plain account line at ok level', () => {
  const health = healthWithTunnel({ account: accountUsage(50) });
  const section = health.sections.find((s) => s.id === 'tunnel_quota');
  assert.ok(section, 'the account line alone keeps the section present');
  assert.equal(section.level, 'ok');
  assert.equal(section.status, 'ok');
  assert.equal(section.meta.account_percent, 50);
  assert.equal(section.meta.account_warn, false);
  // No egress was measured → the account line stands on its own (no empty local-ledger prefix).
  assert.equal(section.detail, 'Microsoft account: 5.0 GB of 5.0 GB used (50%).');
});

test('the account line text is byte-identical to the desktop setup.js builder', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  // Phone side: the server-built detail for a spent meter (101%).
  const health = healthWithTunnel({ egress: null, account: accountUsage(101) });
  const section = health.sections.find((s) => s.id === 'tunnel_quota');
  assert.equal(section.detail, 'Microsoft account: 5.0 GB of 5.0 GB used (101%).');

  // Desktop side: the SAME string from the real _renderMicrosoftAccountUsageLine.
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'setup.js'), 'utf8');
  function extract(name) {
    const start = source.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `missing ${name}`);
    let depth = 0;
    for (let index = source.indexOf('{', start); index < source.length; index++) {
      if (source[index] === '{') depth++;
      if (source[index] === '}' && --depth === 0) return source.slice(start, index + 1);
    }
    throw new Error(`Unterminated setup function: ${name}`);
  }
  const lineElements = {};
  const newElement = () => ({ id: '', className: '', textContent: '', remove() { delete lineElements[this.id]; } });
  const context = {
    document: {
      querySelector: () => ({ appendChild: (el) => { lineElements[el.id] = el; } }),
      getElementById: (id) => lineElements[id] || null,
      createElement: () => newElement(),
    },
  };
  vm.runInNewContext(extract('_renderMicrosoftAccountUsageLine'), context);
  context._renderMicrosoftAccountUsageLine({ tunnel_account_usage: { percent: 101, used_text: '5.0 GB', limit_text: '5.0 GB' } });
  assert.ok(lineElements['setup-ms-account-usage'], 'the desktop account line element is created');
  assert.equal(lineElements['setup-ms-account-usage'].className, 'setup-tunnel-account', 'dim style');
  assert.equal(lineElements['setup-ms-account-usage'].textContent, section.detail, 'byte-identical to the phone line');
  // No payload → the line is removed when present.
  context._renderMicrosoftAccountUsageLine({});
  assert.equal('setup-ms-account-usage' in lineElements, false, 'removed when the meter is absent');
});

test('the desktop badge shows Blocked for a blocked tunnel and offers no Reconnect', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'setup.js'), 'utf8');
  function extract(name) {
    const start = source.indexOf(`function ${name}(`);
    assert.ok(start >= 0);
    let depth = 0;
    for (let index = source.indexOf('{', start); index < source.length; index++) {
      if (source[index] === '{') depth++;
      if (source[index] === '}' && --depth === 0) return source.slice(start, index + 1);
    }
    throw new Error(`Unterminated setup function: ${name}`);
  }
  const badges = [];
  const context = {
    _healthByMethod: { microsoft: { state: 'ok' } },
    _setMethodBadge: (id, text, tone) => badges.push({ id, text, tone }),
  };
  vm.runInNewContext(extract('_isBrokenHealth') + '\n' + extract('_formatTunnelBytes') + '\n' + extract('_blockedUntilLocal') + '\n' + extract('_healthBadgeForState') + '\n' + extract('_applyHealthBadge') + '\n' + extract('_renderTunnelEgressLine'), context);
  const blockedUntil = '2026-10-16T03:37:58.000Z';
  const rec = { state: 'blocked', detail: 'Microsoft Dev Tunnels is refusing this tunnel.', tunnel_block: { kind: 'account_quota', blocked_until: blockedUntil } };
  // _isBrokenHealth treats 'blocked' as broken (banner + broken-toast path).
  assert.equal(context._isBrokenHealth('blocked'), true);
  // The badge names the block window in local time and uses the error tone.
  const badge = context._healthBadgeForState('blocked', rec);
  assert.equal(badge.tone, 'error');
  assert.equal(badge.text, 'Blocked by Microsoft until ' + new Date(blockedUntil).toLocaleString());
  // No action on the record → no Reconnect button; the badge still renders via the fallback path.
  assert.equal(rec.action, undefined, 'blocked records carry no action, so no Reconnect is offered');
  context._applyHealthBadge('microsoft', 'setup-method-microsoft-badge', 'Sign in', 'warn');
  assert.equal(badges.length, 1);
  assert.equal(badges[0].text, 'Ready', 'a healthy record overrides the fallback badge');
  // The egress line uses the shared formatter and wording.
  const lineElements = {};
  const newElement = () => ({
    id: '',
    className: '',
    textContent: '',
    remove() { delete lineElements[this.id]; },
  });
  context.document = {
    querySelector: () => ({ appendChild: (el) => { lineElements[el.id] = el; } }),
    getElementById: (id) => lineElements[id] || null,
    createElement: () => newElement(),
  };
  context._escHtml = (v) => String(v);
  context._renderTunnelEgressLine({ tunnel_egress: { period_bytes: 1500 * 1024 * 1024, quota_bytes: QUOTA_BYTES } });
  assert.ok(lineElements['setup-ms-egress'], 'the egress line element is created');
  assert.equal(lineElements['setup-ms-egress'].className, 'setup-tunnel-account', 'dim style');
  // Byte-identical to the phone's server-built string, trailing period included — asserted
  // against the lib's own wording, not a second hand-typed copy.
  const { formatTunnelBytes } = require('../lib/tunnel-egress-ledger');
  const phoneString = `Tunnel data this month: ${formatTunnelBytes(1500 * 1024 * 1024)} of 5 GB.`;
  assert.equal(lineElements['setup-ms-egress'].textContent, phoneString);
  assert.equal(phoneString, 'Tunnel data this month: 1.5 GB of 5 GB.');
  // No egress payload → the line is removed when present.
  context._renderTunnelEgressLine({});
  assert.equal('setup-ms-egress' in lineElements, false, 'removed when tunnel_egress is absent');
});

test('a blocked transition shows a no-reconnect toast, never a reconnect affordance', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'setup.js'), 'utf8');
  function extract(name) {
    const start = source.indexOf(`function ${name}(`);
    assert.ok(start >= 0);
    let depth = 0;
    for (let index = source.indexOf('{', start); index < source.length; index++) {
      if (source[index] === '{') depth++;
      if (source[index] === '}' && --depth === 0) return source.slice(start, index + 1);
    }
    throw new Error(`Unterminated setup function: ${name}`);
  }
  const toasts = [];
  const notified = [];
  const elements = { 'setup-device-pair-btn': {}, 'setup-device-origin': {} };
  const context = {
    _selectedPhoneAccessMethod: 'microsoft', _phoneAccessMethodTouched: false,
    _lastNetworkSettings: {},
    _canonicalPhoneOrigin: () => 'https://expired.tail.test',
    _healthByMethod: { microsoft: { state: 'blocked', tunnel_block: { kind: 'account_quota', blocked_until: '2026-10-16T03:37:58.000Z' } } },
    _originFromUrl: value => { try { return new URL(value).origin; } catch { return ''; } },
    _microsoftTunnelReady: () => true,
    _deviceClaimVisible: () => false, _hideDeviceClaim: () => {},
    _setDeviceScopeStatus: () => {}, _selectedDeviceScopes: () => [], _scopeListText: () => '',
    document: { getElementById: id => elements[id] || null },
    _renderAccessMethodSelection: () => {}, _renderAccessHealthAlert: () => {},
    _renderTunnelEgressLine: () => {},
    _renderMicrosoftAccountUsageLine: () => {},
    _renderTunnelHostHeaderLine: () => {}, // this line is rendered by its own helper (tested separately)
    _renderTunnelPaceLine: () => {},
    _renderTunnelUnaccountedLine: () => {},
    _brokenConnectionToastState: new Set(), _activeDeviceClaim: null,
    _applySelectedPhoneOrigin: () => {},
    _notifyConnectionBroken: (...args) => notified.push(args),
    showToast: (...args) => toasts.push(args),
  };
  // The REAL _isBrokenHealth/_methodDisplayName/_blockedUntilLocal run here (no stubs):
  // the test proves what the shipped code does with a blocked transition.
  vm.runInNewContext(extract('_isBrokenHealth') + '\n' + extract('_methodDisplayName') + '\n'
    + extract('_blockedUntilLocal') + '\n' + extract('_renderConnectionHealth'), context);
  context._renderConnectionHealth({
    methods: [{ method: 'microsoft', state: 'blocked', detail: 'Microsoft Dev Tunnels is refusing this tunnel.' }],
    transitions: [{ method: 'microsoft', from: 'ok', to: 'blocked' }],
  });
  // The blocked toast names the local unblock time and carries NO onClick (arg index 3).
  assert.equal(toasts.length, 1, 'exactly one toast for the blocked transition');
  assert.equal(toasts[0][0], 'Microsoft Dev Tunnels is refusing this tunnel until ' + new Date('2026-10-16T03:37:58.000Z').toLocaleString());
  assert.equal(toasts[0][3], null, 'no onClick — a blocked tunnel offers no reconnect');
  assert.equal(toasts[0][4].key, 'conn-blocked:microsoft');
  assert.deepEqual(notified, [], 'the click-to-reconnect toast path is not used for blocked');
});

// --- The pace line and the vendor
// reconciliation, byte-identical on the phone section and the desktop card. ----------------------

// The observed 31-day Dev Tunnels quota window.
const PACE_WINDOW_START = Date.UTC(2026, 9, 16, 3, 37);
const PACE_WINDOW_END = Date.UTC(2026, 10, 16, 3, 37);

function paceFor(percent) {
  const tenDays = Math.round((PACE_WINDOW_END - PACE_WINDOW_START) * (10 / 31));
  const { quotaPace } = require('../lib/devtunnel-edge-limit');
  return quotaPace({
    usedBytes: (percent / 100) * QUOTA_BYTES,
    windowStartMs: PACE_WINDOW_START,
    windowEndMs: PACE_WINDOW_END,
    nowMs: PACE_WINDOW_START + tenDays,
    quotaBytes: QUOTA_BYTES,
    last24hBytes: 500 * 1024 * 1024,
  });
}

test('the pace line renders only when the projection is over quota, at warn level', () => {
  const overNote = tunnelPaceNote(paceFor(60));
  assert.match(overNote, /^On pace to exhaust on \d{4}-\d{2}-\d{2}; budget \d+ MB\/day, last 24 h \d+ MB\.$/);
  assert.equal(overNote, 'On pace to exhaust on 2026-11-01; budget 165 MB/day, last 24 h 500 MB.');
  const health = healthWithTunnel({
    egress: { period_start: '2026-10-16T03:37:00.000Z', period_bytes: 0, period_requests: 0, by_class: {}, quota_bytes: QUOTA_BYTES },
    account: accountUsage(60),
    paceNote: overNote,
  });
  const section = health.sections.find((s) => s.id === 'tunnel_quota');
  assert.equal(section.level, 'warning');
  assert.equal(section.status, 'over_pace');
  assert.ok(section.detail.endsWith(overNote), section.detail);
  assert.equal(section.message, section.detail, 'the generic phone renderer shows the same text');
  assert.equal(health.blocking_sections.some((s) => s.id === 'tunnel_quota'), false, 'over pace is NOT blocking');
  assert.equal(health.can_act_now, true);

  // 20% after the same 10 days → no date, no line, and the section stays as it was.
  const underNote = tunnelPaceNote(paceFor(20));
  assert.equal(underNote, '');
  const calm = healthWithTunnel({
    egress: { period_start: '2026-10-16T03:37:00.000Z', period_bytes: 0, period_requests: 0, by_class: {}, quota_bytes: QUOTA_BYTES },
    account: accountUsage(20),
    paceNote: underNote,
  });
  const calmSection = calm.sections.find((s) => s.id === 'tunnel_quota');
  assert.equal(calmSection.detail.includes('On pace to exhaust'), false, calmSection.detail);
  assert.equal(calmSection.status, 'ok');
  assert.equal(calmSection.level, 'ok');
});

test('the 80% warning is unchanged when the projection is on track', () => {
  // 85% of the quota, no projection overrun → the near-quota warning, not over_pace.
  const health = healthWithTunnel({
    egress: { period_start: '2026-10-16T03:37:00.000Z', period_bytes: 0.85 * QUOTA_BYTES, period_requests: 900, by_class: {}, quota_bytes: QUOTA_BYTES },
    paceNote: '',
  });
  const section = health.sections.find((s) => s.id === 'tunnel_quota');
  assert.equal(section.level, 'warning');
  assert.equal(section.status, 'near_quota');
  assert.equal(section.detail, 'Tunnel data this month: 4.3 GB of 5 GB.');
});

test('the reconciliation finding is its own non-blocking phone section', () => {
  const unaccounted = {
    id: 'tunnel_egress_unaccounted', level: 'warn', status: 'unaccounted',
    vendor_delta_bytes: 300e6, ledger_bytes: 0, unaccounted_bytes: 300e6,
    ratio: 0, samples: 2, span_ms: 3 * 3600_000, window_ms: 6 * 3600_000,
  };
  const health = healthWithTunnel({
    egress: { period_start: '2026-10-16T03:37:00.000Z', period_bytes: 0, period_requests: 0, by_class: {}, quota_bytes: QUOTA_BYTES },
    unaccounted,
  });
  const section = health.sections.find((s) => s.id === 'tunnel_egress_unaccounted');
  assert.ok(section, 'flagged reconciliation is impossible to miss on the phone');
  assert.equal(section.level, 'warning');
  assert.equal(section.status, 'unaccounted');
  assert.equal(section.detail, "Microsoft reports 286 MB of tunnel data CTM's ledger did not count (0 MB recorded).");
  assert.equal(section.meta.vendor_delta_bytes, 300e6);
  assert.equal(section.meta.ledger_bytes, 0);
  assert.equal(section.meta.unaccounted_bytes, 300e6);
  assert.equal(health.blocking_sections.some((s) => s.id === 'tunnel_egress_unaccounted'), false, 'never blocking');
  assert.equal(health.can_act_now, true);
  assert.equal(health.degraded_enhancements.some((s) => s.id === 'tunnel_egress_unaccounted'), true);
  // Not flagged → no section at all (the ledger and the meter agree).
  const clean = healthWithTunnel({ egress: { period_bytes: 0, quota_bytes: QUOTA_BYTES } });
  assert.equal(clean.sections.some((s) => s.id === 'tunnel_egress_unaccounted'), false);
});

test('the pace and reconciliation lines are byte-identical on the desktop card', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'setup.js'), 'utf8');
  function extract(name) {
    const start = source.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `missing ${name}`);
    let depth = 0;
    for (let index = source.indexOf('{', start); index < source.length; index++) {
      if (source[index] === '{') depth++;
      if (source[index] === '}' && --depth === 0) return source.slice(start, index + 1);
    }
    throw new Error(`Unterminated setup function: ${name}`);
  }
  const paceNote = tunnelPaceNote(paceFor(60));
  const unaccounted = {
    vendor_delta_bytes: 300e6, ledger_bytes: 0, unaccounted_bytes: 300e6,
    ratio: 0, samples: 2, span_ms: 3 * 3600_000, window_ms: 6 * 3600_000,
  };
  const unaccountedNote = tunnelUnaccountedNote(unaccounted);

  // Phone side: the server-built detail for the same payload.
  const health = healthWithTunnel({
    egress: { period_start: '2026-10-16T03:37:00.000Z', period_bytes: 0, period_requests: 0, by_class: {}, quota_bytes: QUOTA_BYTES },
    account: accountUsage(60),
    paceNote,
    unaccounted,
  });
  const section = health.sections.find((s) => s.id === 'tunnel_quota');
  assert.ok(section.detail.endsWith(paceNote + ' ' + unaccountedNote), section.detail);
  const unaccountedSection = health.sections.find((s) => s.id === 'tunnel_egress_unaccounted');
  assert.equal(unaccountedSection.detail, unaccountedNote);

  // Desktop side: the SAME strings from the real renderers.
  const lineElements = {};
  const newElement = () => ({ id: '', className: '', textContent: '', remove() { delete lineElements[this.id]; } });
  const context = {
    document: {
      querySelector: () => ({ appendChild: (el) => { lineElements[el.id] = el; } }),
      getElementById: (id) => lineElements[id] || null,
      createElement: () => newElement(),
    },
  };
  vm.runInNewContext(extract('_renderTunnelPaceLine') + '\n' + extract('_renderTunnelUnaccountedLine'), context);
  context._renderTunnelPaceLine({ tunnel_egress_pace_note: paceNote });
  context._renderTunnelUnaccountedLine({ tunnel_egress_unaccounted_note: unaccountedNote });
  assert.ok(lineElements['setup-ms-egress-pace'], 'the desktop pace line element is created');
  assert.equal(lineElements['setup-ms-egress-pace'].className, 'setup-tunnel-account', 'dim style');
  assert.equal(lineElements['setup-ms-egress-pace'].textContent, paceNote, 'byte-identical to the phone line');
  assert.ok(lineElements['setup-ms-egress-unaccounted'], 'the desktop reconciliation line element is created');
  assert.equal(lineElements['setup-ms-egress-unaccounted'].className, 'setup-tunnel-account', 'dim style');
  assert.equal(lineElements['setup-ms-egress-unaccounted'].textContent, unaccountedNote, 'byte-identical to the phone section');
  // No payload → both lines are removed when present.
  context._renderTunnelPaceLine({});
  context._renderTunnelUnaccountedLine({});
  assert.equal('setup-ms-egress-pace' in lineElements, false, 'removed when the projection is on track');
  assert.equal('setup-ms-egress-unaccounted' in lineElements, false, 'removed when nothing is flagged');
});
