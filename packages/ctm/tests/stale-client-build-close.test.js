'use strict';
// RED-PROOF: lib/stale-client-build-close.js is net-new (does not exist before this change --
// `git show HEAD~1:packages/ctm/lib/stale-client-build-close.js` -> fatal: path does
// not exist at the point this file was authored). The unit tests below exercise the pure
// decision logic directly; the source-pin test below that asserts server.js's handleClientInfo
// region actually wires the module in (arms the timer, threads `nudged` through, includes
// action/graceMs in the advisory, and closes through `_attributedClose` with its fixed code).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  CLOSE_CODE,
  CLOSE_REASON,
  DEFAULT_GRACE_MS,
  DEFAULT_MAX_ARMS_PER_CLIENT,
  MAX_TRACKED_TAB_IDENTITIES,
  MAX_TRACKED_TAB_IDENTITY_AGE_MS,
  isAssetEpochMismatch,
  staleClientReloadAdvisoryFields,
  shouldCloseStaleClient,
  armStaleClientReloadClose,
  armBudgetFor,
  tabIdentityFor,
  resetForTests,
} = require('../lib/stale-client-build-close');

test('constants: code 4012, reason stale-client-reload, 30s default grace', () => {
  assert.equal(CLOSE_CODE, 4012);
  assert.equal(CLOSE_REASON, 'stale-client-reload');
  assert.equal(DEFAULT_GRACE_MS, 30000);
});

test('isAssetEpochMismatch: true only for a wire-compatible client on a stale asset epoch', () => {
  assert.equal(isAssetEpochMismatch({ protocolCompatible: true, assetCompatible: false, reason: 'asset-epoch-mismatch' }), true);
  assert.equal(isAssetEpochMismatch({ protocolCompatible: false, assetCompatible: false, reason: 'asset-epoch-mismatch' }), false, 'a protocol-incompatible client is a different failure mode');
  assert.equal(isAssetEpochMismatch({ protocolCompatible: true, assetCompatible: true, reason: 'match' }), false);
  assert.equal(isAssetEpochMismatch({ protocolCompatible: true, assetCompatible: false, reason: 'client-asset-epoch-missing' }), false, 'a missing epoch is not the same as a stale one');
});

test('staleClientReloadAdvisoryFields: action reload with the grace window', () => {
  assert.deepEqual(staleClientReloadAdvisoryFields(), { action: 'reload', graceMs: 30000 });
  assert.deepEqual(staleClientReloadAdvisoryFields(5000), { action: 'reload', graceMs: 5000 });
});

test('shouldCloseStaleClient: only when the socket is open AND still on a different epoch', () => {
  assert.equal(shouldCloseStaleClient({ readyState: 1, clientAssetEpoch: 'old', diskAssetEpoch: 'new' }), true);
  assert.equal(shouldCloseStaleClient({ readyState: 1, clientAssetEpoch: 'new', diskAssetEpoch: 'new' }), false, 'the client reconnected/updated onto the current epoch');
  assert.equal(shouldCloseStaleClient({ readyState: 3, clientAssetEpoch: 'old', diskAssetEpoch: 'new' }), false, 'the socket is no longer open');
});

test('armStaleClientReloadClose: fires the close when still open and still stale', () => {
  const ws = { readyState: 1, clientBuild: { assetEpoch: 'old' } };
  const closed = [];
  let scheduledFn = null;
  let scheduledMs = null;
  armStaleClientReloadClose({
    ws,
    graceMs: 30000,
    getDiskAssetEpoch: () => 'new',
    closeFn: (socket) => closed.push(socket),
    scheduleFn: (fn, ms) => { scheduledFn = fn; scheduledMs = ms; return null; },
  });
  assert.equal(scheduledMs, 30000);
  scheduledFn();
  assert.equal(closed.length, 1);
  assert.equal(closed[0], ws);
});

test('armStaleClientReloadClose: does NOT close when the epoch now matches (reconnected in time)', () => {
  const ws = { readyState: 1, clientBuild: { assetEpoch: 'old' } };
  const closed = [];
  let scheduledFn = null;
  armStaleClientReloadClose({
    ws,
    getDiskAssetEpoch: () => 'new',
    closeFn: (socket) => closed.push(socket),
    scheduleFn: (fn) => { scheduledFn = fn; return null; },
  });
  ws.clientBuild.assetEpoch = 'new'; // client-info refreshed with the matching epoch before grace elapsed
  scheduledFn();
  assert.equal(closed.length, 0);
});

test('armStaleClientReloadClose: does NOT close when the socket already closed', () => {
  const ws = { readyState: 1, clientBuild: { assetEpoch: 'old' } };
  const closed = [];
  let scheduledFn = null;
  armStaleClientReloadClose({
    ws,
    getDiskAssetEpoch: () => 'new',
    closeFn: (socket) => closed.push(socket),
    scheduleFn: (fn) => { scheduledFn = fn; return null; },
  });
  ws.readyState = 3; // CLOSED
  scheduledFn();
  assert.equal(closed.length, 0);
});

// ---------------------------------------------------------------------------------------------
// per-clientId arm budget. Each reconnect is a NEW socket, so without this
// budget a tab whose reload never changes the epoch (HTTP-cached index.html, an extension
// pinning old assets, mid-deploy) would be armed and closed 4012 every 30s forever -- the
// paint-recovery reload-loop shape. `resetForTests` isolates each test from module-level
// state that otherwise persists for the process lifetime (by design -- see the module's comment).
// ---------------------------------------------------------------------------------------------

test('armBudgetFor: allows up to DEFAULT_MAX_ARMS_PER_CLIENT (2) arms per clientId, then denies', () => {
  resetForTests();
  assert.equal(DEFAULT_MAX_ARMS_PER_CLIENT, 2);
  const first = armBudgetFor('client-i1-a');
  assert.deepEqual(first, { allowed: true, count: 1 });
  const second = armBudgetFor('client-i1-a');
  assert.deepEqual(second, { allowed: true, count: 2 });
  const third = armBudgetFor('client-i1-a');
  assert.deepEqual(third, { allowed: false, count: 2 }, 'a third arm for the SAME clientId must be denied');
  const fourth = armBudgetFor('client-i1-a');
  assert.deepEqual(fourth, { allowed: false, count: 2 }, 'denial does not keep incrementing the count');
});

test('armBudgetFor: budgets are independent per clientId', () => {
  resetForTests();
  armBudgetFor('client-i1-b');
  armBudgetFor('client-i1-b');
  const otherClientFirst = armBudgetFor('client-i1-c');
  assert.deepEqual(otherClientFirst, { allowed: true, count: 1 }, 'a different clientId gets its own budget');
});

test('armBudgetFor: a custom maxArms overrides the default', () => {
  resetForTests();
  assert.deepEqual(armBudgetFor('client-i1-d', 1), { allowed: true, count: 1 });
  assert.deepEqual(armBudgetFor('client-i1-d', 1), { allowed: false, count: 1 });
});

test('armBudgetFor: an empty/missing clientId still has its own (shared) budget, never throws', () => {
  resetForTests();
  assert.doesNotThrow(() => armBudgetFor(undefined));
  assert.doesNotThrow(() => armBudgetFor(''));
});

// Behavioral composition mirroring server.js's actual sequence (handleClientInfo): a
// mismatch candidate consults the budget before arming; past the budget it must degrade to a
// plain banner (nudged:false, nudgeSuppressed:'arm-budget'), never keep closing the same client
// identity forever across reconnects.
test('composition: 3 successive reconnects from the SAME clientId, still mismatched -- only the first 2 arm', () => {
  resetForTests();
  const clientId = 'client-i1-composition';
  const outcomes = [];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const candidate = isAssetEpochMismatch({ protocolCompatible: true, assetCompatible: false, reason: 'asset-epoch-mismatch' });
    const budget = candidate ? armBudgetFor(clientId) : null;
    const armed = !!(candidate && budget.allowed);
    outcomes.push({
      armed,
      nudged: armed,
      nudgeSuppressed: candidate && !budget.allowed ? 'arm-budget' : '',
    });
  }
  assert.deepEqual(outcomes, [
    { armed: true, nudged: true, nudgeSuppressed: '' },
    { armed: true, nudged: true, nudgeSuppressed: '' },
    { armed: false, nudged: false, nudgeSuppressed: 'arm-budget' },
  ]);
});

// ---------------------------------------------------------------------------------------------
// the budget must key on a tab-stable identity (assetEpoch+loadedAt), NOT
// `ws.clientId` -- server.js mints a fresh crypto.randomUUID() for `clientId` on every
// connection, so keying on it gave every reconnect a virgin budget and the Map grew one entry
// per socket forever without ever actually bounding anything.
// ---------------------------------------------------------------------------------------------

test('tabIdentityFor: pairs assetEpoch with the page-load stamp', () => {
  assert.equal(tabIdentityFor({ assetEpoch: 'e1', loadedAt: '2026-09-06T00:00:00.000Z' }), 'e1:2026-09-06T00:00:00.000Z');
  assert.equal(tabIdentityFor({}), '');
  assert.equal(tabIdentityFor(null), '');
  assert.equal(tabIdentityFor(undefined), '');
});

test('tabIdentityFor: two different tabs (different loadedAt) never collide', () => {
  const a = tabIdentityFor({ assetEpoch: 'e1', loadedAt: 't1' });
  const b = tabIdentityFor({ assetEpoch: 'e1', loadedAt: 't2' });
  assert.notEqual(a, b);
});

test('two connections (reconnects) from the SAME tab identity share one budget', () => {
  resetForTests();
  const clientBuildA1 = { assetEpoch: 'e1', loadedAt: 't1' }; // first socket, this tab
  const clientBuildA2 = { assetEpoch: 'e1', loadedAt: 't1' }; // reconnect -- SAME page load, new ws.clientId
  assert.deepEqual(armBudgetFor(tabIdentityFor(clientBuildA1)), { allowed: true, count: 1 });
  assert.deepEqual(armBudgetFor(tabIdentityFor(clientBuildA2)), { allowed: true, count: 2 });
  assert.deepEqual(armBudgetFor(tabIdentityFor(clientBuildA1)), { allowed: false, count: 2 },
    'a third arm attempt from the same tab identity, across however many reconnects, must still be denied');
});

test('a client without loadedAt has no tab identity and is never budget-limited', () => {
  resetForTests();
  assert.equal(tabIdentityFor({ assetEpoch: 'e1' }), '', 'epoch alone is not a tab identity');
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(armBudgetFor(tabIdentityFor({ assetEpoch: 'e1' })), { allowed: true, count: 0 },
      'no identity -> allowed, nothing recorded (legacy behavior for legacy/mobile clients)');
  }
  // and it must not have polluted a real tab's budget
  assert.deepEqual(armBudgetFor(tabIdentityFor({ assetEpoch: 'e1', loadedAt: 't1' })), { allowed: true, count: 1 });
});

test('size-cap eviction is least-recently-armed, not first-seen', () => {
  resetForTests();
  const now = 1_000_000;
  armBudgetFor('first', 2, now);
  for (let i = 0; i < MAX_TRACKED_TAB_IDENTITIES - 1; i++) armBudgetFor(`k${i}`, 2, now);
  // touching `first` again re-inserts it at the tail; the next overflow evicts k0, not first
  armBudgetFor('first', 2, now);
  armBudgetFor('overflow', 2, now);
  assert.deepEqual(armBudgetFor('first', 2, now), { allowed: false, count: 2 }, 'first survived (count preserved)');
  assert.deepEqual(armBudgetFor('k0', 2, now), { allowed: true, count: 1 }, 'k0 was the one evicted');
});

test('a different tab (different loadedAt) gets its own independent budget', () => {
  resetForTests();
  const tabA = { assetEpoch: 'e1', loadedAt: 't1' };
  const tabB = { assetEpoch: 'e1', loadedAt: 't2' };
  armBudgetFor(tabIdentityFor(tabA));
  armBudgetFor(tabIdentityFor(tabA));
  assert.deepEqual(armBudgetFor(tabIdentityFor(tabA)), { allowed: false, count: 2 });
  assert.deepEqual(armBudgetFor(tabIdentityFor(tabB)), { allowed: true, count: 1 }, 'tab B is unaffected by tab A exhausting its budget');
});

test('entries older than MAX_TRACKED_TAB_IDENTITY_AGE_MS are pruned', () => {
  resetForTests();
  const start = 1_000_000;
  assert.deepEqual(armBudgetFor('old-tab', DEFAULT_MAX_ARMS_PER_CLIENT, start), { allowed: true, count: 1 });
  // Advance past the age ceiling: a fresh armBudgetFor call for a DIFFERENT key triggers the
  // prune pass, after which the old key's budget must have reset (it was evicted, not merely
  // capped) -- proven by re-arming 'old-tab' twice more without hitting a denial.
  const later = start + MAX_TRACKED_TAB_IDENTITY_AGE_MS + 1;
  armBudgetFor('other-tab', DEFAULT_MAX_ARMS_PER_CLIENT, later);
  assert.deepEqual(armBudgetFor('old-tab', DEFAULT_MAX_ARMS_PER_CLIENT, later), { allowed: true, count: 1 },
    'the old entry must have been pruned by age, not still counted at 1/2');
});

test('the tracked-identity count is capped at MAX_TRACKED_TAB_IDENTITIES', () => {
  resetForTests();
  const now = 2_000_000;
  for (let i = 0; i < MAX_TRACKED_TAB_IDENTITIES + 10; i += 1) {
    armBudgetFor(`tab-${i}`, DEFAULT_MAX_ARMS_PER_CLIENT, now);
  }
  // The earliest keys must have been evicted to keep the map bounded; re-arming one of them
  // must look like a brand-new identity (count 1), not a continuation of its prior count.
  assert.deepEqual(armBudgetFor('tab-0', DEFAULT_MAX_ARMS_PER_CLIENT, now), { allowed: true, count: 1 },
    'the oldest tracked identity must have been evicted once the cap was exceeded');
});

// ---------------------------------------------------------------------------------------------
// Source pin: server.js's handleClientInfo actually wires this module in.
// ---------------------------------------------------------------------------------------------

const serverSrc = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

test('source pin: server.js requires lib/stale-client-build-close', () => {
  assert.match(serverSrc, /require\(['"]\.\/lib\/stale-client-build-close['"]\)/);
});

test('source pin: server.js imports tabIdentityFor for the arm-budget key', () => {
  assert.match(serverSrc, /tabIdentityFor:\s*_staleClientReloadTabIdentityFor/);
});

test('source pin: handleClientInfo arms the close and threads action/graceMs/nudged through', () => {
  const fnStart = serverSrc.indexOf('function handleClientInfo(ws, msg) {');
  assert.ok(fnStart >= 0, 'expected to find handleClientInfo');
  const fnEnd = serverSrc.indexOf('\nfunction ', fnStart + 10);
  const fn = serverSrc.slice(fnStart, fnEnd);
  assert.match(fn, /armStaleClientReloadClose\(/, 'must arm the grace-close timer');
  assert.match(fn, /_attributedClose\(/, 'the eventual close must route through the attributed helper');
  assert.match(fn, /initiator:\s*'build-skew'/, 'the close must be attributed to build-skew');
  assert.doesNotMatch(fn, /nudged:\s*false,?\s*\}\)\)/, 'nudged must no longer be a hard-coded literal false');
  // No test previously pinned that the advisory payload actually carries
  // action/graceMs -- only that the FIELDS FUNCTION itself returns the right shape (a caller
  // could still forget to spread it into the real payload sent over the wire).
  assert.match(fn, /\.\.\.\(_armStaleReload \? _staleClientReloadAdvisoryFields\(\) : \{\}\)/,
    'the client-update-available payload must spread staleClientReloadAdvisoryFields() when armed');
  // The arm decision must be budget-gated per clientId, and suppression by
  // budget must be visible in the diagnostic row (nudgeSuppressed), not just a silent no-op.
  assert.match(fn, /_staleClientReloadArmBudgetFor\(_staleClientReloadTabIdentityFor\(ws\.clientBuild\)\)/,
    'arming must be budget-gated per tab identity (assetEpoch+loadedAt), not the per-socket clientId');
  assert.match(fn, /nudgeSuppressed:\s*_staleReloadSuppressed/, 'a budget-denied arm must be visible in the skew row');
  // The timer handle must be stashed so the socket's close handler can
  // clear it (no dangling timer against a dead/replaced ws).
  assert.match(fn, /ws\._staleClientReloadTimer\s*=\s*_armStaleClientReloadClose\(/,
    'the timer handle must be stashed on the socket for later cancellation');
});

test('source pin: the socket close handler clears the stashed grace-close timer', () => {
  const closeStart = serverSrc.indexOf("ws.on('close', () => {");
  assert.ok(closeStart >= 0, 'expected to find the socket close handler');
  // Owner presence prepended a long noteSocketDisconnect line, hence the 1200-char window.
  const window = serverSrc.slice(closeStart, closeStart + 1200);
  assert.match(window, /clearTimeout\(ws\._staleClientReloadTimer\)/,
    'the close handler must clear any armed grace-close timer');
});

// ---------------------------------------------------------------------------------------------
// "The client treats close code 4012 as 'client self-teardown' (crash-only cold
// attach)". INVESTIGATED: the function this referred to,
// `_clearAttachmentTeardownLatches` (public/index.html, once branched on `code !== 4011 && code !== 4012`),
// was permanently retired by the session-runtime reset and is pinned ABSENT by
// tests/session-transport-legacy-deletion-contract.test.js ("the client has no dead socket-wide
// attachment-teardown latch recovery"). `git log -S'_clearAttachmentTeardownLatches' --
// public/index.html` shows no commit has touched it since the reset.
// `ws.onclose` (public/index.html) records `closeEvent.code` into
// `_pendingWsCloseBeacon` for diagnostics ONLY -- grep confirms this is the only place the code
// is read at all; there is no branch to exempt by reason today. Ruling: no production change --
// there is nothing live to fix. The two pins below make this durable: if a future change
// reintroduces code-keyed close handling, it must be proven to leave `stale-client-reload`
// (this 4012) on the ordinary reconnect path, not a special one.
//
// REVISED: the pin's second read is now REAL.
// `ws.onclose` also passes the close code to `_transitionSessionTransport({type:'socket-closed',
// code})`, and session-transport-state classifies that code as planned-restart for RFC 6455
// 1001/1012 and connection-lost for everything else
// (public/js/session-transport-state.js PLANNED_RESTART_CLOSE_CODES). That is the intended,
// documented behaviour -- the client must tell a restart from a drop to word the overlay -- so the
// pin moves from "exactly one read" to "exactly these two reads" and discharges the requirement
// requirement the way it was written: 4012 is NOT a planned-restart code, so it stays on the
// ordinary reconnect path. The behavioural assertion below proves that against the real transport
// module rather than restating the list.
// ---------------------------------------------------------------------------------------------

test('the client has no code-keyed crash-only close handling to exempt', () => {
  const indexSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.doesNotMatch(indexSrc, /function _clearAttachmentTeardownLatches/,
    'no dead socket-wide attachment-teardown latch recovery may exist (mirrors the legacy-deletion-contract pin)');
  const oncloseStart = indexSrc.indexOf('ws.onclose = (closeEvent) => {');
  assert.ok(oncloseStart >= 0, 'expected to find the client ws.onclose handler');
  const braceStart = indexSrc.indexOf('{', oncloseStart);
  let depth = 0;
  let oncloseEnd = braceStart;
  for (let cursor = braceStart; cursor < indexSrc.length; cursor += 1) {
    if (indexSrc[cursor] === '{') depth += 1;
    else if (indexSrc[cursor] === '}') { depth -= 1; if (depth === 0) { oncloseEnd = cursor; break; } }
  }
  const onclose = indexSrc.slice(oncloseStart, oncloseEnd + 1);
  // Two reads and only these two: the transport's cause classification and the generic
  // diagnostics beacon. A third would be new code-keyed behaviour with no home.
  const codeReads = onclose.match(/closeEvent\??\.code/g) || [];
  assert.equal(codeReads.length, 2, `ws.onclose must read closeEvent.code in exactly two places, the transport cause and the diagnostics beacon (found ${codeReads.length})`);
  assert.match(onclose, /_transitionSessionTransport\(\{\s*type:\s*'socket-closed',\s*code:\s*Number\(closeEvent\?\.code\)\s*\|\|\s*0\s*\}\)/,
    'the close code may reach the transport only as its planned-restart/connection-lost cause');
  assert.match(onclose, /code:\s*Number\(closeEvent\?\.code\)\s*\|\|\s*0/,
    'the diagnostics beacon must still record the close code');
  // The requirement, proved behaviourally: stale-client-reload's 4012 must take the ORDINARY
  // reconnect path. It is not a planned-restart code, so the transport classifies it
  // connection-lost exactly like any other unannounced drop.
  const { createSessionTransportState, TransportReason } = require('../public/js/session-transport-state');
  const transport = createSessionTransportState();
  transport.transition({ type: 'connect' });
  transport.transition({ type: 'hello-accepted' });
  assert.equal(transport.transition({ type: 'socket-closed', code: CLOSE_CODE }).reason, TransportReason.CONNECTION_LOST,
    `close ${CLOSE_CODE} (stale-client-reload) must stay on the ordinary reconnect path, not a planned restart`);
});
