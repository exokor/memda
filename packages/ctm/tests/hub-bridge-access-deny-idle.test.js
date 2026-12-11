'use strict';

// The three things that made the browser ask FLOOD unanswerable, pinned here.
//
//   a Deny is a STATE: the same (machine, session, tier) asks again -> hub_grant_denied,
//          no pending row, no broadcast (the 30 s poller goes quiet instead of re-asking).
//   a grant for the triple — the session's own, or a machine-scoped '*' one that covers it —
//          clears the deny, so the next decide() allows via 'grant' (and a lapsed grant asks afresh).
//   a deny lapses after DENY_TTL_SEC on the INJECTED clock, and the triple asks again.
//   a row nobody re-asked for its TTL is gone from listPending() in exactly ONE cleared frame;
//          a row re-asked inside the TTL (the dedupe hit) survives.
//   decideRelay reads trust the way decide() does: `always` covers read/exec via trust
//          and NEVER a browser op, which still needs its own grant (or raises the pair-keyed ask).
//   an ORIGIN-LESS browser mint may be machine-scoped ('*'), and decide() allows every session.
//   nor may it be durable: `always:true` stores a trust-file `grants` row, session-scoped or '*',
//          which still allows after a store reset.
//   a DOOR-shaped browser mint (one carrying `origins`) keeps both refusals — grant_invalid, no
//          trust write, no door row.
//   a GENERIC browser mint writes no door row at all, for any scope or duration (widened):
//          TTL and `always`, session-scoped and '*'. A DOOR mint (one naming an origin) still writes its
//          own row exactly as before.
//   a '*' grant clears every open GENERIC browser row in one call, and Revoke makes decide() ask
//          again — while a per-origin door row is never touched.
//   read/exec `always` grants are byte-for-byte what they were.
//
// The refusals above are keyed on the DOOR FIELDS, not on `tier === 'browser'`.
//
// The pending store gives an ask a
// 24 h life measured from its LAST ask (the 600 s idle prune is gone), a durable mirror
// (`<dataDir>/hub-bridge-pending.json`) that survives a restart, and a TOMBSTONE naming what happened
// to an id (`allow`/`deny`/`expired`). Those cases are pinned at the bottom of this file:
//   an ask with no re-ask is listed at +23 h and gone at +24 h + 1 s, tombstoned `expired`.
//   `_resetForTests({keepDisk:true})` keeps open asks with the same ids and a re-ask dedupes.
//   a grant that answers an ask tombstones `allow`; Deny tombstones `deny` (the latch unchanged).
//   a `kind:'browser'` row is never pruned, indexed or persisted by the pending store.
//   the file is mode 0600, written atomically, and a corrupt file restores nothing + audits it.
//
// Everything is driven directly: a temp data dir, an INJECTED clock and a recorded broadcast — no
// server, no port, no child process, no real timer and no real sleep.
//
// The pending rows, the remembered denials and the idle stamps are the module's own in-memory
// state, so every test starts from `_resetForTests()` plus a policy-free data dir.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const access = require('../lib/hub-bridge-access');
// The idle window itself — read from the store module that prunes on it, never a
// copy of the number, so this file can never drift from the rule it pins.
const { ASK_IDLE_TTL_MS } = require('../lib/hub-bridge-pending');

const MACHINE = 'box-instance-1';
const SESSION = 'caller-session-1';
const OTHER = 'caller-session-2';

const ACTOR = 'ctm-box-a';
const TARGET = 'ctm-machine-b-local-3456';
const PAIR = 'ctm-box-a->ctm-machine-b-local-3456';

let tmpRoot = '';
let clock = 1_000_000;
let uuidSeq = 0;
let broadcasts = [];

function makeDeps(overrides = {}) {
  return {
    dataDir: tmpRoot,
    now: () => clock,
    randomUUID: () => `pending-${++uuidSeq}`,
    broadcast: (frame) => broadcasts.push(frame),
    ...overrides,
  };
}

/** One decide() for the test's own machine/session at `tier`. */
function decide(tier, overrides = {}) {
  return access.decide({ machineId: MACHINE, callerSessionId: SESSION, tier, ...overrides });
}

/** Raise one ask and return its pending id. */
function ask(tier, overrides = {}) {
  const decision = decide(tier, overrides);
  assert.equal(decision.code, 'hub_grant_required', `asking for ${tier} raises the ask`);
  return decision.pendingId;
}

/** One decideRelay call for the pair, at `tier`. */
function relay(tier) {
  return access.decideRelay({
    actorId: ACTOR,
    actorName: 'Box A',
    targetId: TARGET,
    targetName: 'Box B',
    callerSessionId: SESSION,
    tier,
    op: `relay.${tier}`,
    args: { command: 'hostname' },
  });
}

const framesOf = (type) => broadcasts.filter((frame) => frame.type === type);

/** Keep an open row ALIVE by ACTIVITY — one status read per HALF idle window, the
 *  cadence of a session that is still waiting (`memda_owner_ask_status`). The row's `askedAt` — the 24 h
 *  CAP's origin — never moves, so a case that keeps a row alive this way is measuring the cap, not the
 *  idle rule. The last read lands exactly at `untilMs`, so the row is open at that instant. */
function keepAlive(rowId, untilMs) {
  const store = access.pendingStore();
  const step = Math.floor(ASK_IDLE_TTL_MS / 2);
  for (let at = clock + step; at <= untilMs; at += step) store.noteActivity(rowId, at);
}

test.before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-bridge-deny-idle-'));
});

test.beforeEach(async () => {
  clock = 1_000_000;
  uuidSeq = 0;
  broadcasts = [];
  // Let the PREVIOUS test's queued writes land before its files are removed: both stores write on a
  // chain, and a row still in flight would otherwise reappear in this test's file.
  await access.flushAudit();
  await access.flushPending();
  // A policy-free, audit-free data dir: the three files are the only durable state this module has.
  fs.rmSync(path.join(tmpRoot, access.TRUST_FILE), { force: true });
  fs.rmSync(path.join(tmpRoot, access.AUDIT_FILE), { force: true });
  fs.rmSync(path.join(tmpRoot, access.PENDING_FILE), { force: true });
  access._resetForTests();
  access.configure(makeDeps());
});

test.after(() => {
  access._resetForTests();
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// a Deny is a state, not a missing row
// ---------------------------------------------------------------------------------------------

test('a Deny is remembered — the same triple is refused with hub_grant_denied, with no row and no frame', () => {
  const pendingId = ask('exec');
  assert.equal(access.listPending().length, 1);
  assert.equal(access.denyPending(pendingId), true);
  assert.deepEqual(access.listPending(), []);

  broadcasts = [];
  // The poll that caused the flood: the same (machine, session, tier) asks again, forever, silently.
  for (let i = 0; i < 5; i += 1) {
    clock += 30_000;
    assert.deepEqual(
      decide('exec', { op: 'exec', args: { command: 'hostname' } }),
      { allow: false, code: 'hub_grant_denied', tier: 'exec' },
      'a denied triple is refused, not re-asked',
    );
  }
  assert.deepEqual(access.listPending(), [], 'a denied ask creates no row');
  assert.deepEqual(broadcasts, [], 'and the toolbar is never told about it');

  // The deny is keyed per (machine, session, tier): a different tier and a different session still ask.
  assert.equal(decide('read').code, 'hub_grant_required', 'the deny covers its own tier only');
  assert.equal(decide('exec', { callerSessionId: OTHER }).code, 'hub_grant_required', 'nor another session');
  assert.equal(decide('exec', { machineId: 'another-box' }).code, 'hub_grant_required', 'nor another machine');
  assert.equal(access.listPending().length, 3);
});

test('the deny is asked for the row that was denied, and only a REAL deny records one', () => {
  const pendingId = ask('read');
  // An unknown id is a no-op and must not deny anything (path is unchanged).
  assert.equal(access.denyPending('no-such-row'), false);
  assert.equal(decide('read').code, 'hub_grant_required', 'nothing was denied');
  assert.equal(access.denyPending(pendingId), true);
  assert.equal(decide('read').code, 'hub_grant_denied');
  // A second deny of the same (now gone) row is still the no-op it was.
  assert.equal(access.denyPending(pendingId), false);
  assert.equal(decide('read').code, 'hub_grant_denied', 'the recorded deny survives the no-op');
});

test('a session grant for the triple clears the deny — the next decide allows via grant', async () => {
  const pendingId = ask('exec');
  access.denyPending(pendingId);
  assert.equal(decide('exec').code, 'hub_grant_denied');

  await access.grantGrants({ machineId: MACHINE, callerSessionId: SESSION, tier: 'exec', ttlSec: 60 });
  assert.deepEqual(decide('exec'), { allow: true, via: 'grant' }, 'the answer clears the state');
  assert.deepEqual(decide('read'), { allow: true, via: 'grant' }, 'exec still implies read');

  // The deny is gone, not merely shadowed: once the grant lapses the call asks afresh.
  clock += 61_000;
  assert.equal(decide('exec').code, 'hub_grant_required', 'a lapsed grant asks again, it does not stay denied');
  assert.equal(access.listPending().length, 1);

  // ...and a deny for a DIFFERENT session is not the one this grant answered.
  const otherAsk = access.decide({ machineId: MACHINE, callerSessionId: OTHER, tier: 'exec' }).pendingId;
  access.denyPending(otherAsk);
  await access.grantGrants({ machineId: MACHINE, callerSessionId: SESSION, tier: 'read', ttlSec: 60 });
  assert.equal(
    access.decide({ machineId: MACHINE, callerSessionId: OTHER, tier: 'exec' }).code,
    'hub_grant_denied',
    'a session grant answers its own session',
  );
});

test('a machine-scoped "*" grant covers — and therefore clears — every session\'s deny of that machine', async () => {
  const mine = ask('read');
  access.denyPending(mine);
  const theirs = access.decide({ machineId: MACHINE, callerSessionId: OTHER, tier: 'read' }).pendingId;
  access.denyPending(theirs);
  access.decide({ machineId: 'another-box', callerSessionId: SESSION, tier: 'read' });
  const elsewhere = access.listPending().find((row) => row.machineId === 'another-box').id;
  access.denyPending(elsewhere);

  await access.grantGrants({ machineId: MACHINE, callerSessionId: access.ALL_SESSIONS, tier: 'read', ttlSec: 60 });
  assert.deepEqual(decide('read'), { allow: true, via: 'grant' }, 'the machine grant answers this session');
  assert.deepEqual(
    access.decide({ machineId: MACHINE, callerSessionId: OTHER, tier: 'read' }),
    { allow: true, via: 'grant' },
    'and every other session of the machine',
  );
  // The other machine's deny is untouched: it is a different key.
  assert.equal(access.decide({ machineId: 'another-box', callerSessionId: SESSION, tier: 'read' }).code, 'hub_grant_denied');
});

test('the deny lapses after DENY_TTL_SEC on the injected clock, and the triple asks again', () => {
  assert.equal(access.DENY_TTL_SEC, 3600, 'the exported constant is the documented hour');
  access.denyPending(ask('exec'));

  clock += access.DENY_TTL_SEC * 1000 - 1;
  assert.equal(decide('exec').code, 'hub_grant_denied', 'one millisecond inside the TTL is still denied');

  clock += 1;
  broadcasts = [];
  const again = decide('exec');
  assert.equal(again.code, 'hub_grant_required', 'a lapsed deny is not a deny');
  assert.equal(typeof again.pendingId, 'string');
  assert.notEqual(again.pendingId, '');
  const pending = access.listPending();
  assert.equal(pending.length, 1, 'the fresh ask is one row again');
  assert.equal(pending[0].id, again.pendingId);
  assert.equal(framesOf('hub-bridge-pending').length, 1, 'and it is broadcast as a NEW ask');
});

// ---------------------------------------------------------------------------------------------
// idle rows age out
// ---------------------------------------------------------------------------------------------

test('an idle row is pruned by listPending() in ONE cleared frame; a row re-asked inside the TTL survives', () => {
  assert.equal(access.PENDING_TTL_SEC, 86_400, 'the exported constant is the documented 24 hours');
  const keptId = ask('read');
  const idleId = access.decide({ machineId: MACHINE, callerSessionId: OTHER, tier: 'exec' }).pendingId;
  assert.equal(access.listPending().length, 2);

  // The kept row's session polls (the chrome-door shim's interval) for longer than the silent row can
  // live: every poll is a DEDUPE HIT — activity on the row — so the row stays while the silent one ages
  // out. The poll is a TENTH of the 30 min idle window, so the premise holds by the row's
  // own activity rather than by a prune happening to land between two polls.
  const pollMs = ASK_IDLE_TTL_MS / 10;
  for (let elapsed = 0; elapsed < access.PENDING_TTL_SEC * 1000 + 60_000; elapsed += pollMs) {
    clock += pollMs;
    assert.equal(decide('read').pendingId, keptId, 'the dedupe hit names the same row');
  }
  assert.ok(clock > 1_000_000 + access.PENDING_TTL_SEC * 1000, 'the clock is past the TTL');

  broadcasts = [];
  const rows = access.listPending();
  assert.deepEqual(rows.map((row) => row.id), [keptId], 'only the silent row went away');
  const cleared = framesOf('hub-bridge-pending-cleared');
  assert.equal(cleared.length, 1, 'one frame per prune batch');
  assert.deepEqual(cleared[0].ids, [idleId]);

  // Nothing left to prune: a second read is silent, and the surviving row is still there.
  broadcasts = [];
  assert.deepEqual(access.listPending().map((row) => row.id), [keptId]);
  assert.deepEqual(broadcasts, [], 'a prune with nothing to prune broadcasts nothing');

  // The prune also drops the dedupe index entry, so the triple that went quiet asks again as a NEW row
  // rather than being handed a dangling id.
  clock += 30_000;
  const fresh = access.decide({ machineId: MACHINE, callerSessionId: OTHER, tier: 'exec' });
  assert.equal(fresh.code, 'hub_grant_required');
  assert.notEqual(fresh.pendingId, idleId, 'the pruned row is really gone');
  assert.notEqual(fresh.pendingId, keptId);
});

test('a prune at exactly PENDING_TTL_SEC is idle, and an ORIGIN (browser) row keeps its own TTL', () => {
  const rowId = ask('read');
  // with a 30 min idle window, a row reaches the 24 h CAP only while ACTIVITY keeps it
  // open — and this case is the CAP, so the row is kept alive (a status read per half window, its
  // `askedAt` untouched) all the way to one millisecond before it.
  const cap = clock + access.PENDING_TTL_SEC * 1000;
  keepAlive(rowId, cap - 1000);
  clock = cap - 1;
  // The origin row is born just before the plain row's TTL, so both are open at that instant and the
  // two clocks can be told apart (the browser row's own TTL is far shorter).
  const originRow = access.requestBrowserPending({
    machineId: MACHINE,
    machineName: 'Box A',
    callerSessionId: OTHER,
    origin: 'https://example.com',
    tool: 'navigate',
  });
  assert.equal(originRow.kind, 'browser');
  assert.equal(access.listPending().length, 2, 'one millisecond inside the plain TTL keeps both');

  clock += 1;
  broadcasts = [];
  const rows = access.listPending();
  assert.deepEqual(rows.map((row) => row.id), [originRow.id], 'the plain row is idle at exactly the TTL; the origin row is not');
  assert.deepEqual(framesOf('hub-bridge-pending-cleared').map((frame) => frame.ids), [[rowId]]);

  // The origin row is ruled by the browser store's own TTL (BROWSER_PENDING_TTL_SEC), not by this store.
  broadcasts = [];
  clock += access.BROWSER_PENDING_TTL_SEC * 1000;
  assert.deepEqual(access.listPending(), [], 'the browser row expires on its own clock');
  assert.equal(framesOf('hub-bridge-pending-cleared').length, 1, 'and its own prune broadcasts the cleared frame');
});

test('a browser row keeps its OWN 15-min clock, and a plain ask kept waiting on is open 1 ms before its 24 h TTL', () => {
  const rowId = ask('read');
  const cap = clock + access.PENDING_TTL_SEC * 1000;
  const originRow = access.requestBrowserPending({
    machineId: MACHINE,
    machineName: 'Box A',
    callerSessionId: OTHER,
    origin: 'https://example.com',
    tool: 'navigate',
  });
  assert.equal(access.listPending().length, 2);

  // The browser row is swept on its own clock, far inside 24 h — and by the browser store, not here.
  broadcasts = [];
  clock += access.BROWSER_PENDING_TTL_SEC * 1000;
  assert.deepEqual(access.listPending().map((row) => row.id), [rowId], 'the browser row is gone; the plain ask is not');
  assert.deepEqual(framesOf('hub-bridge-pending-cleared').map((frame) => frame.ids), [[originRow.id]]);

  // one millisecond inside the plain row's 24 h TTL it is still open — kept so by
  // ACTIVITY (a status read per half idle window); its `askedAt`, the cap's origin, never moves.
  keepAlive(rowId, cap - 1000);
  clock = cap - 1;
  assert.deepEqual(access.listPending().map((row) => row.id), [rowId], 'still listed at 24 h minus 1 ms');
  assert.equal(access.pendingTombstoneOf(rowId), null, 'and it has no tombstone while it is open');

  // ...and idle at exactly the TTL, in ONE cleared frame.
  clock += 1;
  broadcasts = [];
  assert.deepEqual(access.listPending(), [], 'the plain row is idle at exactly its TTL');
  assert.deepEqual(framesOf('hub-bridge-pending-cleared').map((frame) => frame.ids), [[rowId]]);
  assert.deepEqual(access.pendingTombstoneOf(rowId), { outcome: 'expired', at: clock }, 'the expiry is remembered');
});

// ---------------------------------------------------------------------------------------------
// the relay path reads trust exactly like the local one
// ---------------------------------------------------------------------------------------------

test('with trust `always`, decideRelay allows read/exec via trust and refuses the browser tier', async () => {
  await access.writeTrust({ default: 'ask', machines: { [ACTOR]: 'always', [TARGET]: 'always' } });
  assert.equal(access.relayTrust(ACTOR, TARGET), 'always');

  assert.deepEqual(relay('read'), { allow: true, via: 'trust' });
  assert.deepEqual(relay('exec'), { allow: true, via: 'trust' });
  assert.deepEqual(access.listPending(), [], 'a trust-covered tier never raises the pair ask');

  // it used to allow EVERY tier, which is the ambient browser consent now forbidden. The browser
  // op falls through to the grant lookups and raises the ask, keyed by the PAIR.
  const browser = relay('browser');
  assert.equal(browser.allow, false);
  assert.equal(browser.code, 'hub_grant_required');
  assert.equal(browser.tier, 'browser');
  const pending = access.listPending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].id, browser.pendingId);
  assert.equal(pending[0].machineId, PAIR, 'the pair ask is keyed by the pair, as before');
  assert.equal(pending[0].tier, 'browser');

  // An explicit `always` PAIR entry behaves the same way: read/exec via trust, browser never.
  await access.grantGrants({ machineId: PAIR, callerSessionId: SESSION, tier: 'browser', ttlSec: 60, origins: ['https://example.com'] });
  assert.deepEqual(relay('browser'), { allow: true, via: 'grant' }, 'the pair-keyed browser grant is what allows it');
  await access.revokeGrants({ machineId: PAIR, callerSessionId: SESSION, tier: 'browser' });

  await access.writeTrust({ default: 'ask', machines: { [ACTOR]: 'ask', [TARGET]: 'ask', [PAIR]: 'always' } });
  assert.equal(access.relayTrust(ACTOR, TARGET), 'always');
  assert.deepEqual(relay('exec'), { allow: true, via: 'trust' });
  assert.equal(relay('browser').code, 'hub_grant_required', 'an explicit pair `always` is still no browser consent');
});

// ---------------------------------------------------------------------------------------------
// a browser grant is never durable... for a DOOR grant; the DOOR FIELDS split the two gates
// ---------------------------------------------------------------------------------------------
//
// The old rule refused '*' and `always` for EVERY `tier:'browser'` mint, because the chrome door can
// read neither. Both refusals are keyed on the DOOR FIELDS instead: a mint that carries origins/mode/
// developer/sharedPageIds/lead is a door grant and is refused exactly as before; an ORIGIN-LESS mint is
// the generic gate's own ask and takes all four answers like a read/exec grant.

test('a DOOR-shaped browser grant is still refused for always and for "*" — grant_invalid, no side effect', async () => {
  // A door mint is one that names an origin: THAT is what keeps it a door row.
  await assert.rejects(
    () => access.grantGrants({ machineId: MACHINE, callerSessionId: SESSION, tier: 'browser', always: true, origins: ['https://example.com'] }),
    (error) => error.code === 'grant_invalid',
    'always:true is refused for a door (origins-bearing) browser grant',
  );
  assert.deepEqual(access.listGrants(), [], 'nothing was minted');
  assert.equal(fs.existsSync(access.trustPath()), false, 'and nothing was written to the trust file');
  assert.equal(access.browserGrantFor(MACHINE, SESSION), null, 'nor to the door');

  // The same call with a DURATION is what the browser card sends, and it is unchanged.
  const grant = await access.grantGrants({ machineId: MACHINE, callerSessionId: SESSION, tier: 'browser', ttlSec: 60, origins: ['https://example.com'] });
  assert.equal(grant.always, false);
  assert.equal(grant.ttlSec, 60);
  assert.deepEqual(access.decide({ machineId: MACHINE, callerSessionId: SESSION, tier: 'browser' }), { allow: true, via: 'grant' });

  // The machine-scope refusal keeps its own place beside it — still for a DOOR mint (both are
  // grant_invalid), and with NO pending row touched either.
  broadcasts = [];
  await assert.rejects(
    () => access.grantGrants({ machineId: MACHINE, callerSessionId: access.ALL_SESSIONS, tier: 'browser', ttlSec: 60, origins: ['https://example.com'] }),
    (error) => error.code === 'grant_invalid',
  );
  assert.equal(fs.existsSync(access.trustPath()), false, 'the refusal wrote no trust file');
  assert.equal(access.browserGrantFor(MACHINE, access.ALL_SESSIONS), null, 'and no door row for "*"');
});

test('an ORIGIN-LESS browser mint may be machine-scoped — decide() allows every session through it', async () => {
  const grant = await access.grantGrants({ machineId: MACHINE, callerSessionId: access.ALL_SESSIONS, tier: 'browser', ttlSec: 3600 });
  assert.deepEqual(grant, {
    machineId: MACHINE, callerSessionId: access.ALL_SESSIONS, tier: 'browser', scope: 'machine', always: false, ttlSec: 3600,
    expiresAt: clock + 3600 * 1000,
    // The TTL mint's ack now says
    // whether the grant was mirrored to `hub-bridge-ttl-grants.json` before this resolved.
    persisted: true,
  });
  assert.deepEqual(decide('browser'), { allow: true, via: 'grant' }, 'this session is covered');
  assert.deepEqual(
    access.decide({ machineId: MACHINE, callerSessionId: OTHER, tier: 'browser' }),
    { allow: true, via: 'grant' },
    'and every other session of the machine (the point of the fix)',
  );
  // Another machine is a different key: it still asks.
  assert.equal(access.decide({ machineId: 'another-box', callerSessionId: SESSION, tier: 'browser' }).code, 'hub_grant_required');
});

test('an ORIGIN-LESS browser grant may be DURABLE — session-scoped and "*" — and survives a store reset', async () => {
  const mine = await access.grantGrants({ machineId: MACHINE, callerSessionId: SESSION, tier: 'browser', always: true });
  assert.deepEqual(mine, {
    machineId: MACHINE, callerSessionId: SESSION, tier: 'browser', scope: 'session', always: true, ttlSec: null, expiresAt: null,
  });
  const every = await access.grantGrants({ machineId: MACHINE, callerSessionId: access.ALL_SESSIONS, tier: 'browser', always: true });
  assert.equal(every.scope, 'machine');
  assert.equal(every.always, true);

  const onDisk = JSON.parse(fs.readFileSync(access.trustPath(), 'utf8'));
  assert.deepEqual(onDisk.grants.map((row) => [row.callerSessionId, row.tier]), [[SESSION, 'browser'], ['*', 'browser']]);
  assert.deepEqual(onDisk.machines, {}, '`always` is never machine trust — no `machines` row was written');

  // A "restart": the in-memory TTL map is empty, the trust file is what decides. Both kinds still allow.
  access._resetForTests();
  access.configure(makeDeps());
  assert.deepEqual(decide('browser'), { allow: true, via: 'grant' });
  assert.deepEqual(
    access.decide({ machineId: MACHINE, callerSessionId: OTHER, tier: 'browser' }),
    { allow: true, via: 'grant' },
    'the durable "*" row covers every session after the re-read',
  );
});

test('a GENERIC browser mint writes NO door row — for any scope, TTL (widened)', async () => {
  // A machine-scoped generic mint (TTL): no door row for anyone.
  await access.grantGrants({ machineId: MACHINE, callerSessionId: access.ALL_SESSIONS, tier: 'browser', ttlSec: 3600 });
  assert.equal(access.browserGrantFor(MACHINE, SESSION), null, 'no row for a session of the machine');
  assert.equal(access.browserGrantFor(MACHINE, OTHER), null, 'nor for another');
  assert.equal(access.browserGrantFor(MACHINE, access.ALL_SESSIONS), null, 'nor for the sentinel itself');
  // ... and neither does a SESSION-scoped generic mint: it has no door fields, so it is not the door's
  // consent and must not leave an observe-only row shadowing the session's per-origin card.
  await access.grantGrants({ machineId: MACHINE, callerSessionId: SESSION, tier: 'browser', ttlSec: 60 });
  assert.equal(access.browserGrantFor(MACHINE, SESSION), null, 'a session-scoped generic TTL mint writes no door row');
  // The generic gate itself is unaffected: the pair key still allows.
  assert.deepEqual(decide('browser'), { allow: true, via: 'grant' });
  // A DOOR mint — the one that names an origin — still writes its row, exactly as before.
  await access.grantGrants({ machineId: MACHINE, callerSessionId: SESSION, tier: 'browser', ttlSec: 60, origins: ['https://example.com'], mode: 'act' });
  const row = access.browserGrantFor(MACHINE, SESSION);
  assert.ok(row, 'a door mint is still recorded at the door');
  assert.deepEqual(row.origins, ['https://example.com']);
  assert.equal(row.mode, 'act');
});

// the door reads no durable trust
// row either. `lib/hub-bridge-browser-access.js` `grantFor` used to synthesize an origin-less
// observe-only row from a durable `tier:'browser'` `grants` row; since a durable door mint is forbidden,
// such a row is always a GENERIC grant, and the door must not read it — under "always" the shadow it
// cast on the session's real per-origin card would have been permanent.
test('a durable GENERIC mint reaches no door row either — session or "*"', async () => {
  await access.grantGrants({ machineId: MACHINE, callerSessionId: SESSION, tier: 'browser', always: true });
  assert.deepEqual(decide('browser'), { allow: true, via: 'grant' }, 'the generic gate honours the durable row');
  assert.equal(access.browserGrantFor(MACHINE, SESSION), null, 'a durable generic mint writes no door row');

  await access.grantGrants({ machineId: MACHINE, callerSessionId: access.ALL_SESSIONS, tier: 'browser', always: true });
  assert.equal(access.browserGrantFor(MACHINE, access.ALL_SESSIONS), null, 'nor for the machine-scoped one');
  assert.equal(access.browserGrantFor(MACHINE, OTHER), null, 'nor for any session it covers');
  assert.deepEqual(
    access.decide({ machineId: MACHINE, callerSessionId: OTHER, tier: 'browser' }),
    { allow: true, via: 'grant' },
    'while the generic gate still covers every session',
  );
  // Both rows ARE durable — for the generic gate: the trust file is where its own `always` lives.
  const onDisk = JSON.parse(fs.readFileSync(access.trustPath(), 'utf8'));
  assert.deepEqual(onDisk.grants.map((row) => [row.callerSessionId, row.tier]), [[SESSION, 'browser'], ['*', 'browser']]);
});

test('a "*" browser grant clears every open GENERIC browser row, and Revoke makes decide() ask again', async () => {
  const mine = ask('browser');
  const theirs = access.decide({ machineId: MACHINE, callerSessionId: OTHER, tier: 'browser' }).pendingId;
  // A door ask (kind:'browser' + origin) belongs to lib/hub-bridge-browser-access.js: _clearPending
  // must not touch it.
  const door = access.requestBrowserPending({ machineId: MACHINE, callerSessionId: OTHER, origin: 'https://example.com', tool: 'click' });
  assert.equal(access.listPending().length, 3, 'two generic rows and one door row are open');

  await access.grantGrants({ machineId: MACHINE, callerSessionId: access.ALL_SESSIONS, tier: 'browser', ttlSec: 60 });
  assert.deepEqual(access.listPending().map((row) => row.id), [door.id], 'one click answered every generic browser row; the door row stays');
  assert.deepEqual(decide('browser'), { allow: true, via: 'grant' });
  assert.notEqual(mine, theirs, 'two distinct sessions, two distinct rows');

  await access.revokeGrants({ machineId: MACHINE, callerSessionId: access.ALL_SESSIONS, tier: 'browser' });
  assert.equal(decide('browser').code, 'hub_grant_required', 'a revoked grant asks again');
  assert.equal(access.listPending().length, 2, 'the fresh generic row, plus the untouched door row');
});

test('read/exec `always` grants are unchanged — durable, idempotent, and still callable for "*"', async () => {
  const read = await access.grantGrants({ machineId: MACHINE, callerSessionId: SESSION, tier: 'read', always: true });
  assert.deepEqual(read, {
    machineId: MACHINE, callerSessionId: SESSION, tier: 'read', scope: 'session', always: true, ttlSec: null, expiresAt: null,
  });
  const exec = await access.grantGrants({ machineId: MACHINE, callerSessionId: access.ALL_SESSIONS, tier: 'exec', always: true });
  assert.equal(exec.scope, 'machine');
  assert.equal(exec.always, true);

  const onDisk = JSON.parse(fs.readFileSync(access.trustPath(), 'utf8'));
  assert.deepEqual(onDisk.grants.map((row) => [row.callerSessionId, row.tier]), [[SESSION, 'read'], ['*', 'exec']]);
  assert.deepEqual(onDisk.machines, {}, 'no trust row was written');

  // Still idempotent per triple, and still honoured after a "restart".
  await access.grantGrants({ machineId: MACHINE, callerSessionId: SESSION, tier: 'read', always: true });
  assert.equal(JSON.parse(fs.readFileSync(access.trustPath(), 'utf8')).grants.length, 2);
  access._resetForTests();
  access.configure(makeDeps());
  assert.deepEqual(decide('read'), { allow: true, via: 'grant' });
  assert.deepEqual(access.decide({ machineId: MACHINE, callerSessionId: 'never-granted', tier: 'exec' }), { allow: true, via: 'grant' });
});

// =============================================================================================
// an ask lives
// 24 h from its LAST ask, survives a restart, and leaves a tombstone naming what happened to it.
// =============================================================================================

/** The audit file's parsed lines, oldest first. */
async function auditLines() {
  await access.flushAudit();
  const file = path.join(tmpRoot, access.AUDIT_FILE);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

/** The temp siblings an atomic write leaves behind, if any. */
const pendingTemps = () => fs.readdirSync(tmpRoot).filter((name) => name.startsWith(`.${access.PENDING_FILE}.tmp-`));

test('an ask kept waiting on is listed at +23 h and gone at +24 h + 1 s, with an `expired` tombstone', async () => {
  const id = ask('exec');
  assert.deepEqual(access.listPending().map((row) => row.id), [id]);

  // 23 h in, kept ALIVE the whole way (the idle window is 30 min, so plain silence would
  // end the row far sooner — this case is the 24 h CAP, which no amount of activity moves).
  keepAlive(id, clock + 23 * 3600 * 1000);
  broadcasts = [];
  clock += 23 * 3600 * 1000;
  assert.deepEqual(access.listPending().map((row) => row.id), [id], 'an ask still being waited on is listed at 23 h');
  assert.deepEqual(broadcasts, [], 'nothing changed, so nothing was broadcast');
  assert.equal(access.pendingTombstoneOf(id), null, 'an open ask has no tombstone');

  // One second past the 24 h TTL it is gone, in exactly ONE cleared frame, and the reason is remembered.
  broadcasts = [];
  clock += 3600 * 1000 + 1000;
  assert.deepEqual(access.listPending(), [], '24 h + 1 s of silence ends the ask');
  assert.deepEqual(framesOf('hub-bridge-pending-cleared').map((frame) => frame.ids), [[id]]);
  assert.deepEqual(access.pendingTombstoneOf(id), { outcome: 'expired', at: clock });

  // The tombstone is durable: it is what a restart must still answer a decision with.
  await access.flushPending();
  const file = JSON.parse(fs.readFileSync(access.pendingPath(), 'utf8'));
  assert.deepEqual(file.rows, [], 'the expired row was pruned from the file too');
  assert.deepEqual(file.tombstones, [{ id, outcome: 'expired', at: clock }]);
});

test('a re-ask refreshes the row\'s clock — it is a dedupe HIT, not a new ask', async () => {
  const id = ask('exec');
  await access.flushPending();
  assert.equal(JSON.parse(fs.readFileSync(access.pendingPath(), 'utf8')).rows[0].askedAt, clock);

  clock += 23 * 3600 * 1000;
  const reAskedAt = clock;
  const again = access.decide({ machineId: MACHINE, callerSessionId: SESSION, tier: 'exec' });
  assert.equal(again.code, 'hub_grant_required');
  assert.equal(again.pendingId, id, 'the dedupe hit names the SAME row');
  await access.flushPending();
  assert.equal(
    JSON.parse(fs.readFileSync(access.pendingPath(), 'utf8')).rows[0].askedAt,
    clock,
    'the re-ask re-stamped the row, so its 24 h starts again',
  );

  // 24 h after the RE-ASK (and 47 h after the first) the row is still open — kept alive by activity
  // with its cap still running from the RE-ASK: a re-ask really did restart the clock.
  keepAlive(id, reAskedAt + 23 * 3600 * 1000);
  clock += 23 * 3600 * 1000;
  assert.deepEqual(access.listPending().map((row) => row.id), [id], 'the refreshed ask is still listed');
});

test('`_resetForTests({keepDisk:true})` is a RESTART — the open asks come back with the same ids', async () => {
  const id = ask('exec');
  await access.flushPending();

  access._resetForTests({ keepDisk: true });
  access.configure(makeDeps());
  assert.deepEqual(access.listPending().map((row) => row.id), [id], 'an open ask survives the restart');

  broadcasts = [];
  const again = access.decide({ machineId: MACHINE, callerSessionId: SESSION, tier: 'exec' });
  assert.equal(again.pendingId, id, 'a re-ask after the restart dedupes to the same row');
  assert.deepEqual(broadcasts, [], 'a dedupe hit broadcasts nothing');
});

test('a row asked for more than 60 s in the FUTURE is a clock artefact and is dropped at hydrate', async () => {
  ask('exec');
  await access.flushPending();
  const onDisk = JSON.parse(fs.readFileSync(access.pendingPath(), 'utf8'));
  fs.writeFileSync(
    access.pendingPath(),
    `${JSON.stringify({ v: 1, rows: [{ ...onDisk.rows[0], askedAt: clock + 120_000 }], tombstones: [] })}\n`,
  );

  access._resetForTests({ keepDisk: true });
  access.configure(makeDeps());
  assert.deepEqual(access.listPending(), [], 'a row asked for in the future is not trusted');

  const restores = (await auditLines()).filter((row) => row.kind === 'pending_restore');
  assert.equal(restores.length, 1, 'the hydrate audit says what it did');
  assert.equal(restores[0].ok, true);
  assert.equal(restores[0].kept, 0);
  assert.deepEqual(restores[0].dropped, { expired: 0, preBoot: 0, futureDated: 1, invalid: 0 });
});

test('a grant that answers an ask leaves an `allow` tombstone; Deny leaves `deny` (latch unchanged)', async () => {
  const allowed = ask('read');
  await access.grantGrants({ machineId: MACHINE, callerSessionId: SESSION, tier: 'read', ttlSec: 60 });
  assert.deepEqual(access.listPending(), [], 'the grant cleared the ask');
  assert.deepEqual(access.pendingTombstoneOf(allowed), { outcome: 'allow', at: clock });

  // A trust write that makes the machine `always` answers its open asks the same way.
  const trusted = access.decide({ machineId: MACHINE, callerSessionId: OTHER, tier: 'exec' }).pendingId;
  await access.writeTrust({ machines: { [MACHINE]: 'always' } });
  assert.deepEqual(access.listPending(), []);
  assert.deepEqual(access.pendingTombstoneOf(trusted), { outcome: 'allow', at: clock });

  // Deny: the row goes, the tombstone says `deny`, and the LATCH is untouched — the triple is still
  // refused (never re-asked) until a grant answers it.
  await access.writeTrust({ machines: { [MACHINE]: 'ask' } });
  const denied = ask('exec');
  assert.equal(access.denyPending(denied), true);
  assert.deepEqual(access.pendingTombstoneOf(denied), { outcome: 'deny', at: clock });
  broadcasts = [];
  assert.deepEqual(decide('exec'), { allow: false, code: 'hub_grant_denied', tier: 'exec' }, 'the deny latch is unchanged');
  assert.deepEqual(broadcasts, [], 'and a denied triple is never re-broadcast');
});

test('a `kind:`browser` row is never indexed, pruned or PERSISTED by the pending store', async () => {
  const plain = ask('read');
  const browser = access.requestBrowserPending({ machineId: MACHINE, callerSessionId: OTHER, origin: 'https://example.com', tool: 'click' });
  assert.equal(browser.kind, 'browser');
  await access.flushPending();

  // The browser row is on the shared list (the toolbar renders one list), but not in this store's file.
  assert.deepEqual(access.listPending().map((row) => row.id).sort(), [browser.id, plain].sort());
  const file = JSON.parse(fs.readFileSync(access.pendingPath(), 'utf8'));
  assert.deepEqual(file.rows.map((row) => row.id), [plain], 'the file carries this store\'s own rows only');

  // The pending store's prune does not touch it: the browser store's own clock does (15 min, not 24 h).
  clock += access.BROWSER_PENDING_TTL_SEC * 1000;
  assert.deepEqual(access.listPending().map((row) => row.id), [plain], 'the browser row went on its own clock');
  assert.equal(access.pendingTombstoneOf(browser.id), null, 'and this store records no tombstone for it');
});

test('the file is mode 0600, written atomically, and a corrupt file restores nothing (audited)', async () => {
  ask('exec');
  await access.flushPending();
  assert.equal(fs.statSync(access.pendingPath()).mode & 0o777, 0o600, 'the ask file is owner-only');
  assert.deepEqual(pendingTemps(), [], 'no half-written sibling survives the rename');

  // A corrupt file restores NOTHING and says so in the audit — never a silent empty list.
  fs.writeFileSync(access.pendingPath(), '{not json');
  access._resetForTests({ keepDisk: true });
  access.configure(makeDeps());
  assert.deepEqual(access.listPending(), [], 'a broken file restores nothing');
  const bad = (await auditLines()).filter((row) => row.kind === 'pending_restore');
  assert.equal(bad.length, 1);
  assert.equal(bad[0].ok, false);
  assert.equal(bad[0].reason, 'invalid');

  // An UNREADABLE one (a directory where the file belongs) is reported the same way, not thrown.
  // `pendingPath()` reads the CURRENT deps, so the data dir is re-bound BEFORE any path is touched —
  // an unconfigured module resolves its paths to the real data dir.
  const pendingFile = access.pendingPath();
  access._resetForTests({ keepDisk: true });
  fs.rmSync(pendingFile, { force: true });
  fs.mkdirSync(pendingFile);
  access.configure(makeDeps());
  assert.deepEqual(access.listPending(), [], 'an unreadable file restores nothing either');
  const unreadable = (await auditLines()).filter((row) => row.kind === 'pending_restore' && row.ok === false);
  assert.deepEqual(unreadable.map((row) => row.reason), ['invalid', 'unreadable']);
});
