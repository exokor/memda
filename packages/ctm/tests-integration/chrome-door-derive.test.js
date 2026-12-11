'use strict';
// A delegated worker's browser grant is DERIVED from its lead's, never granted independently.
//
//   A worker delegated with `browser: true` by a lead with NO live grant is refused with
//          `chrome_grant_required` naming the lead; with one, the derived grant ⊆ the lead's.
//   Revoking the lead's grant revokes every grant derived from it (the cascade).
//   The `chrome.grant.derive` op (tier `browser`, caller = the LEAD) runs on the hub.
//
// The op is driven through the REAL hub-bridge dispatcher (lib/hub-bridge.js#handleRequest) — the
// same decision path `POST /api/hub-bridge/call` uses — with the REAL access store and a real
// temp data dir. Nothing is stubbed except the clock and the data dir; no Chrome and no second
// server are started.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const access = require('../lib/hub-bridge-access');
const hubBridge = require('../lib/hub-bridge');
const { createChromeGrantDeriveOp } = require('../lib/hub-bridge-ops');
const { resolveWorkerChrome, revokeWorkerToken } = require('../lib/chrome-door/worker-grant');

const MACHINE = 'hub-instance-derive';
const LEAD = '11111111-2222-3333-4444-555555555555';
const WORKER = '66666666-7777-8888-9999-aaaaaaaaaaaa';
const ORIGIN_A = 'https://registrar.example';
const ORIGIN_B = 'https://example.com';

let tmpRoot = '';
let tmpData = '';
let clock = Date.parse('2026-11-16T12:00:00.000Z');

function linkFor() {
  return { machineInstanceId: MACHINE, machineName: 'Chrome Host', kind: 'control' };
}

/** Drive one frame through the real dispatcher and return the single response frame. */
async function sendDerive(args, overrides = {}) {
  const frames = [];
  await hubBridge.handleRequest(linkFor(), {
    type: 'hub-bridge-request',
    v: 1,
    rid: `rid-${Math.random().toString(16).slice(2)}`,
    callerSessionId: LEAD,
    op: 'chrome.grant.derive',
    args,
    ...overrides,
  }, (frame) => frames.push(frame));
  assert.equal(frames.length, 1, 'exactly one response per rid');
  return frames[0];
}

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-derive-'));
  tmpData = path.join(tmpRoot, 'data');
  fs.mkdirSync(tmpData, { recursive: true });
  configureAccess();
  configureBridge();
  hubBridge.registerOp('chrome.grant.derive', createChromeGrantDeriveOp({ access }));
});

after(() => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* expected: best-effort tmp cleanup */ }
});

beforeEach(() => {
  configureAccess();
  configureBridge();
  clock = Date.parse('2026-11-16T12:00:00.000Z');
});

/** The real access store over a real temp data dir with a controllable clock. */
function configureAccess() {
  access._resetForTests();
  access.configure({ dataDir: tmpData, now: () => clock });
}

/** The real hub-bridge dispatcher deps: identity from the LINK, decisions from the access store. */
function configureBridge() {
  hubBridge._resetForTests();
  hubBridge.configure({
    selfIdentity: () => ({ instanceId: MACHINE, displayName: 'Chrome Host' }),
    getMirrorSessionMachine: (id) => (id === LEAD || id === WORKER ? { machineInstanceId: MACHINE, machineName: 'Chrome Host' } : null),
    now: () => clock,
    decide: (request) => access.decide(request),
    audit: (entry) => access.audit(entry),
  });
}

async function grantLead(fields = {}) {
  await access.grantGrants({
    machineId: MACHINE, callerSessionId: LEAD, tier: 'browser', ttlSec: 3600,
    origins: [ORIGIN_A, ORIGIN_B], mode: 'act', developer: true, ...fields,
  });
}

// ---------------------------------------------------------------------------------------------
// No lead grant → chrome_grant_required
// ---------------------------------------------------------------------------------------------

test('with no live lead grant, grantDerived refuses chrome_grant_required', async () => {
  const result = await access.grantDerived({ machineId: MACHINE, leadSessionId: LEAD, workerSessionId: WORKER });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'chrome_grant_required');
  assert.match(result.message, new RegExp(LEAD));
});

test('over the bridge, a lead with no browser tier is refused (hub_grant_required → chrome_grant_required)', async () => {
  const frame = await sendDerive({ workerSessionId: WORKER });
  assert.equal(frame.ok, false);
  assert.equal(frame.error.code, 'hub_grant_required');
  // resolveWorkerChrome normalizes the lane's refusal into the door's vocabulary.
  const resolved = await resolveWorkerChrome({
    workerSessionId: WORKER, leadSessionId: LEAD, repoRoot: '/Users/example/tools', port: 3456,
    tokenPath: undefined,
    deps: {
      tokenStore: { ensure: async () => ({ path: '/tmp/tok' }) },
      isHost: () => false,
      callBridge: async () => ({ ok: false, error: { code: 'hub_grant_required', message: 'no browser tier' } }),
    },
  });
  assert.equal(resolved.browser.granted, false);
  assert.equal(resolved.browser.code, 'chrome_grant_required');
  assert.ok(resolved.mount, 'the worker still gets the mount');
});

// ---------------------------------------------------------------------------------------------
// derived ⊆ lead
// ---------------------------------------------------------------------------------------------

test('a requested origin outside the lead grant is refused, not silently widened', async () => {
  await grantLead();
  const result = await access.grantDerived({
    machineId: MACHINE, leadSessionId: LEAD, workerSessionId: WORKER, origins: [ORIGIN_A, 'https://evil.example'],
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'chrome_grant_required');
  assert.deepEqual(result.missing, ['https://evil.example']);
});

test('DERIVED ⊆ LEAD — origins are the intersection, mode/developer are clamped, expiry never exceeds the lead', async () => {
  await grantLead({ origins: [ORIGIN_A], mode: 'observe', developer: false, ttlSec: 600 });
  const result = await access.grantDerived({
    machineId: MACHINE, leadSessionId: LEAD, workerSessionId: WORKER,
    origins: [ORIGIN_A, ORIGIN_B], mode: 'act', developer: true, ttlSec: 28800,
  });
  // ORIGIN_B is outside the lead grant → refusal.
  assert.equal(result.ok, false);

  await access._resetForTests();
  access.configure({ dataDir: tmpData, now: () => clock });
  await grantLead({ origins: [ORIGIN_A], mode: 'observe', developer: false, ttlSec: 600 });
  const ok = await access.grantDerived({
    machineId: MACHINE, leadSessionId: LEAD, workerSessionId: WORKER,
    origins: [ORIGIN_A], mode: 'act', developer: true, ttlSec: 28800,
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.grant.origins, [ORIGIN_A]);
  assert.equal(ok.grant.mode, 'observe', 'observe-leading grant cannot confer act');
  assert.equal(ok.grant.developer, false, 'developer needs the lead to hold it');
  assert.equal(ok.grant.leadSessionId, LEAD);
  const lead = access.browserGrantFor(MACHINE, LEAD);
  assert.ok(ok.grant.expiresAt <= lead.expiresAt, 'derived expiry never exceeds the lead');
});

test('an empty origin request inherits ALL of the lead’s origins', async () => {
  await grantLead({ origins: [ORIGIN_A, ORIGIN_B] });
  const result = await access.grantDerived({ machineId: MACHINE, leadSessionId: LEAD, workerSessionId: WORKER });
  assert.equal(result.ok, true);
  assert.deepEqual([...result.grant.origins].sort(), [ORIGIN_A, ORIGIN_B].sort());
});

// ---------------------------------------------------------------------------------------------
// The cascade revoke
// ---------------------------------------------------------------------------------------------

test('revoking the lead’s browser grant revokes every grant derived from it', async () => {
  await grantLead();
  const first = await access.grantDerived({ machineId: MACHINE, leadSessionId: LEAD, workerSessionId: WORKER });
  assert.equal(first.ok, true);
  assert.ok(access.browserGrantFor(MACHINE, WORKER), 'the derived grant is live before the revoke');

  await access.revokeGrants({ machineId: MACHINE, callerSessionId: LEAD, tier: 'browser' });

  assert.equal(access.browserGrantFor(MACHINE, LEAD), null, 'the lead grant is gone');
  assert.equal(access.browserGrantFor(MACHINE, WORKER), null, 'the derived grant went with it');
});

// ---------------------------------------------------------------------------------------------
// The op over the real dispatcher
// ---------------------------------------------------------------------------------------------

test('the chrome.grant.derive op mints the derived grant when the LEAD holds a browser grant', async () => {
  await grantLead({ origins: [ORIGIN_A], mode: 'act' });
  const frame = await sendDerive({ workerSessionId: WORKER, origins: [ORIGIN_A] });
  assert.equal(frame.ok, true);
  assert.equal(frame.result.granted, true);
  assert.equal(frame.result.grant.leadSessionId, LEAD);
  assert.deepEqual(frame.result.grant.origins, [ORIGIN_A]);
  assert.ok(access.browserGrantFor(MACHINE, WORKER), 'the derived grant is stored on the host');
});

test('a workerSessionId of the machine sentinel is refused (grant_invalid)', async () => {
  await grantLead();
  const frame = await sendDerive({ workerSessionId: access.ALL_SESSIONS });
  assert.equal(frame.ok, false);
  assert.equal(frame.error.code, 'grant_invalid');
});

test('the delegate wiring (prepareWorkerCreation) returns the mount and the derived grant', async () => {
  const { prepareWorkerCreation } = require('../lib/session-create/worker-creation-policy');
  const { createTokenStore } = require('../lib/chrome-door/tokens');
  const dataDir = path.join(tmpRoot, 'wire-tokdata');
  fs.mkdirSync(dataDir, { recursive: true });
  const tokenStore = createTokenStore({ dataDir });
  await grantLead({ origins: [ORIGIN_A] });
  const deps = {
    dbModule: {},
    homedir: '/home/x',
    findProjectConfig: () => null,
    chrome: { tokenStore, isHost: () => true, access },
  };
  const opts = {
    browser: true, browserOrigins: [ORIGIN_A], workerId: WORKER,
    mcpServers: [],
  };
  const out = await prepareWorkerCreation({
    opts, cwd: '/tmp/proj', agent: 'claude', deps,
    callerAuthority: { parent_ctm_session_id: LEAD }, warnIgnoredConcurrencyKey: () => {}, DelegateError: class extends Error {},
  });
  assert.ok(out.chromeMount, 'the mount is returned');
  assert.equal(out.chromeMount.tokenPath, tokenStore.pathFor(WORKER));
  assert.equal(out.browserGrant.granted, true);
});

test('resolveWorkerChrome mints a token file and revokeWorkerToken removes it', async () => {
  const dataDir = path.join(tmpRoot, 'tokdata');
  fs.mkdirSync(dataDir, { recursive: true });
  const { createTokenStore } = require('../lib/chrome-door/tokens');
  const tokenStore = createTokenStore({ dataDir });
  await grantLead();
  const resolved = await resolveWorkerChrome({
    workerSessionId: WORKER, leadSessionId: LEAD, repoRoot: '/Users/example/tools', port: 3456, machineId: MACHINE,
    deps: { tokenStore, isHost: () => true, access },
  });
  assert.equal(resolved.browser.granted, true);
  assert.equal(resolved.mount.tokenPath, tokenStore.pathFor(WORKER));
  assert.ok(fs.existsSync(resolved.mount.tokenPath), 'the token file exists');
  // The mount spec never carries the token bytes — only the path.
  const bytes = fs.readFileSync(resolved.mount.tokenPath, 'utf8').trim();
  assert.ok(bytes.length > 0);
  assert.ok(!resolved.mount.args.join('\u0000').includes(bytes), 'no token bytes in argv');
  assert.equal(await revokeWorkerToken(WORKER, { tokenStore }), true);
  assert.ok(!fs.existsSync(resolved.mount.tokenPath), 'the token file is gone after revoke');
});
