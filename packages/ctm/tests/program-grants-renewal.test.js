'use strict';

// The RENEWABLE standing push grant — a standing go whose first attestation was the owner's own
// and whose quote carries an OPEN-ENDED phrase ("from now on", "always", ...). Each spent use slides its
// expiry to now + 7 d and lifts its use headroom, so it never runs out while in use; it still expires
// after 7 idle days and revoke stops it at once. A sha-bound (exact) row and a standing go
// for "just this once" are unchanged.
//
// Split out of tests/program-grants.test.js (tools/file-size-lint.js file-size view: that file is at its
// 1500-line cap). The harness below is a COPY of the host file's fixtures — a test file never imports
// another test file — and covers exactly what these cases need (the real store over an in-memory handle,
// a fake clock, the click attestation and the READ path).
//
// Tier: unit. Requires no port, no process and no wall clock: every decision comes from the injected
// `now`.

const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const grantsModule = require('../lib/program/grants');
const renewalModule = require('../lib/program/standing-renewal');
// The pure on-the-table leaf, driven directly by the unlisted-shape probes at the end.
const standingBindingModule = require('../lib/program/standing-binding');
const programsApi = require('../lib/api/programs');
// The production v2-store door the fresh-evidence cases drive, plus the read-your-writes
// seam (lib/program/grant-evidence-fresh.js) they stub. Required here for the cases ported below.
const freshModule = require('../lib/program/grant-evidence-fresh');
const { ensureConversationStoreV2 } = require('../lib/conversation-store-v2');
const { ensureRemoteRelaySchema } = require('../lib/remote-relay-store');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const EM = 'sess-em';
const TL = 'sess-tl';
const T0 = 1_700_000_000_000;
const SHA_A = 'a'.repeat(40);
const GIT_URL_SSH = 'git@github.com:owner/repo.git';

// --- fixtures -------------------------------------------------------------------------------------

// One program with a live TL lane and an EM, all written through the real store, plus a mutable fake
// clock so "expired" is decided by the test and never by the wall clock. (The production shape — a
// store answering Promises — is exercised by the host file's `promisedStore`; nothing here needs it.)
function world({ ownerEvidence, routeGrantIssued, ensureTranscriptFresh } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog', title: 'Program', emCtmSessionId: EM, charterJson: '{"goal_md":"go"}',
    createdAt: '2026-11-05T00:00:00.000Z',
  }).id;
  const ticketId = mutate('programLaneCreate', {
    programId, slug: 'lane', title: 'Lane', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: TL,
    createdAt: '2026-11-05T00:00:00.000Z',
  }).ticket_id;
  mutate('programMemberUpsert', {
    ctmSessionId: TL, programId, role: 'tl', ticketId, joinedAt: '2026-11-05T00:00:00.000Z',
  });
  mutate('programMemberUpsert', {
    ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: '2026-11-05T00:00:00.000Z',
  });
  const clock = { t: T0 };
  // `ownerEvidence` injects the owner-words reader seam — without one the module keeps its
  // pending-only behaviour. Copied from the host file's world() (a test file never imports another).
  const grants = grantsModule.createGrants({
    store: mutate, db, now: () => clock.t,
    ...(ownerEvidence ? { ownerEvidence } : {}),
    // The re-attest registry's two seams — the delivery a re-attested activation fires and
    // the read-your-writes call the backstop tick makes. Injected only when a case drives them.
    ...(routeGrantIssued ? { routeGrantIssued } : {}),
    ...(ensureTranscriptFresh ? { ensureTranscriptFresh } : {}),
  });
  return { db, store, mutate, grants, clock, programId, ticketId };
}

const GIT_TARGET = Object.freeze({ remote_url: GIT_URL_SSH, ref: 'refs/heads/main', sha: SHA_A });

function requestGitGrant(w, overrides = {}) {
  return w.grants.requestGrant({
    programId: w.programId,
    emSessionId: EM,
    granteeSessionId: TL,
    action: 'git_push',
    target: GIT_TARGET,
    quote: 'push memda-oss 00000000',
    ...overrides,
  });
}

function approve(w, id, ownerAuth = { client: 'test' }) {
  return w.grants.attestOwnerClick({ id, ownerAuth });
}

function checkGit(w, id, target = GIT_TARGET, callerSessionId = TL) {
  return w.grants.checkGrant({ id, callerSessionId, action: 'git_push', target });
}

function grantRow(db, id) {
  return db.prepare('SELECT * FROM program_grants WHERE id = ?').get(String(id));
}

// --- the renewable predicate --------------------------------------------------------------

const RENEWABLE_QUOTE = 'synthetic: push both remotes going forward';
const ONE_ROUND_QUOTE = 'push both when ready, just do it';
const STANDING_TARGET = Object.freeze({ remote_url: GIT_URL_SSH, ref: 'refs/heads/main' });

/**
 * A RENEWABLE standing row through the owner-CLICK path (the click still proves the first go —
 * the quote the card showed is the open-ended one). `overrides` reach `requestGrant`.
 */
async function renewableByClick(w, overrides = {}) {
  const added = await w.grants.requestGrant({
    programId: w.programId, emSessionId: EM, action: 'git_push', standing: true,
    target: STANDING_TARGET, quote: RENEWABLE_QUOTE, ...overrides,
  });
  await approve(w, added.id);
  return added;
}

test('renewal: isRenewableStanding is read from the row alone', () => {
  const base = {
    action: 'git_push',
    target: { remote_url: GIT_URL_SSH, ref: 'refs/heads/main', standing: true },
    attestation: { kind: 'owner_click', at: new Date(T0).toISOString() },
    quote: RENEWABLE_QUOTE,
  };
  assert.equal(grantsModule.isRenewableStanding(base), true, 'standing + owner_click + "always … from now on"');
  assert.equal(grantsModule.isRenewableStanding({
    ...base, attestation: { kind: 'owner_words' }, quote: "You don't need to ask my approval in the future",
  }), true, 'standing + owner_words + "in the future"');
  // "push both when ready, just do it" is a go for THIS round, not forever.
  assert.equal(grantsModule.isRenewableStanding({ ...base, quote: 'push both when ready, just do it' }), false);
  // A sha-bound (exact) row is not a standing row.
  assert.equal(grantsModule.isRenewableStanding({ ...base, target: { remote_url: GIT_URL_SSH, ref: 'refs/heads/main', sha: SHA_A } }), false);
  // attestation missing / never an owner kind.
  assert.equal(grantsModule.isRenewableStanding({ ...base, attestation: null }), false);
  assert.equal(grantsModule.isRenewableStanding({ ...base, attestation: { kind: 'ruling' } }), false);
  // never any action but git_push.
  assert.equal(grantsModule.isRenewableStanding({ ...base, action: 'npm_publish' }), false);
  assert.equal(grantsModule.isRenewableStanding(null), false);
  // the pure phrase matchers share ONE rule (a phrase as written, a single word on its boundaries).
  assert.equal(grantsModule.openEndedPhrase('push it, from now on'), true);
  assert.equal(grantsModule.openEndedPhrase('push it until further notice'), true);
  assert.equal(grantsModule.openEndedPhrase('this is a company matter'), false, 'the bare word "any" never fires inside "company"');
  assert.equal(grantsModule.openEndedPhrase('push both when ready, just do it'), false);
  // the leaf is the single definition (grants.js re-exports it), so both spellings agree.
  assert.equal(renewalModule.isRenewableStanding, grantsModule.isRenewableStanding);
  assert.equal(renewalModule.renewsOnApproval, grantsModule.renewsOnApproval);
  // the switch turns the whole predicate off — read at call time through lib/env-flags.js.
  const previous = process.env.CTM_PROGRAM_STANDING_RENEWAL;
  process.env.CTM_PROGRAM_STANDING_RENEWAL = '0';
  try {
    assert.equal(grantsModule.standingRenewalEnabled(), false);
    assert.equal(grantsModule.isRenewableStanding(base), false, 'CTM_PROGRAM_STANDING_RENEWAL=0 restores today');
    assert.equal(grantsModule.renewsOnApproval(base), false, 'and the pending-card answer with it');
  } finally {
    if (previous === undefined) delete process.env.CTM_PROGRAM_STANDING_RENEWAL;
    else process.env.CTM_PROGRAM_STANDING_RENEWAL = previous;
  }
  assert.equal(grantsModule.standingRenewalEnabled(), true, 'default ON in source');
});

test('renewal: a renewable row survives past its first max_uses', async () => {
  const w = world();
  const added = await renewableByClick(w, { maxUses: 2 });
  assert.equal(grantRow(w.db, added.id).state, 'active');

  for (let i = 1; i <= 5; i += 1) {
    const spent = await w.grants.consumeGrant({ id: added.id, callerSessionId: TL });
    assert.equal(spent.ok, true, `consume ${i}`);
    assert.equal(spent.renewed, true, `consume ${i} renewed`);
    assert.equal(spent.consumed_uses, i);
  }
  const row = grantRow(w.db, added.id);
  assert.equal(row.state, 'active', 'the row is never consumed out while it renews');
  assert.equal(row.consumed_uses, 5);
  assert.ok(Number(row.max_uses) >= 6, `headroom is lifted past the count (max_uses=${row.max_uses})`);
});

test('renewal: a spend slides expires_at to now + 7 d, and never back', async () => {
  const w = world();
  // A 7 d first window, so the row is still live when the clock moves inside it.
  const added = await renewableByClick(w, { ttlMs: grantsModule.STANDING_RENEW_IDLE_MS });
  const stored = grantRow(w.db, added.id).expires_at;
  // Fixed-width UTC ISO, so MAX() over TEXT orders by time.
  assert.match(stored, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, 'expires_at is a toIso() string');
  assert.equal(stored.length, 24);
  assert.equal(Date.parse(stored), T0 + grantsModule.STANDING_RENEW_IDLE_MS);

  // now + 7 d is LATER than the stored value: the expiry slides forward.
  w.clock.t = T0 + 2 * 24 * 60 * 60 * 1000;
  const slid = await w.grants.consumeGrant({ id: added.id, callerSessionId: TL });
  assert.equal(slid.ok, true);
  assert.equal(slid.renewed, true);
  assert.equal(slid.expires_at, new Date(w.clock.t + grantsModule.STANDING_RENEW_IDLE_MS).toISOString());
  assert.equal(grantRow(w.db, added.id).expires_at, slid.expires_at);

  // The stored value is now LATER than now + 7 d: the expiry does not move back.
  const later = grantRow(w.db, added.id).expires_at;
  w.clock.t = T0; // now + 7 d is T0 + 7 d, well before `later`
  const kept = await w.grants.consumeGrant({ id: added.id, callerSessionId: TL });
  assert.equal(kept.ok, true);
  assert.equal(grantRow(w.db, added.id).expires_at, later, 'MAX(expires_at, …) never shortens an expiry');
});

test('renewal: a non-renewable standing row still runs out at max_uses', async () => {
  const w = world();
  const added = await w.grants.requestGrant({
    programId: w.programId, emSessionId: EM, action: 'git_push', standing: true,
    target: STANDING_TARGET, quote: ONE_ROUND_QUOTE, maxUses: 1,
  });
  await approve(w, added.id);
  assert.equal(grantsModule.isRenewableStanding(grantsModule.toGrantRow(grantRow(w.db, added.id))), false, 'a one-round go is not renewable');

  // The result object is EXACTLY today's — no renewed/expires_at keys.
  assert.deepEqual(await w.grants.consumeGrant({ id: added.id, callerSessionId: TL }), { ok: true, consumed_uses: 1 });
  assert.equal(grantRow(w.db, added.id).state, 'consumed', 'max_uses:1 is spent in one use, as today');
  const after = await w.grants.consumeGrant({ id: added.id, callerSessionId: TL });
  assert.equal(after.ok, false);
  assert.equal(after.reason, 'consumed');
});

test('renewal: revoke stops a renewable row at once, with no store write', async () => {
  const w = world();
  const added = await renewableByClick(w);
  const before = grantRow(w.db, added.id);
  assert.deepEqual(await w.grants.revokeGrant({ id: added.id, by: EM }), { ok: true, changes: 1 });

  const refused = await w.grants.consumeGrant({ id: added.id, callerSessionId: TL });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'revoked');
  assert.equal(refused.renewed, undefined, 'a refused spend reports no renewal');

  const checked = await checkGit(w, added.id, { remote_url: GIT_URL_SSH, ref: 'refs/heads/main', sha: SHA_A });
  assert.equal(checked.valid, false);
  assert.equal(checked.reason, 'revoked');
  assert.equal(checked.renewable, true, 'the row is still a renewable ROW — it is simply revoked');

  const after = grantRow(w.db, added.id);
  assert.equal(after.consumed_uses, before.consumed_uses, 'no use was spent');
  assert.equal(after.expires_at, before.expires_at, 'no expiry was written');
});

test('renewal: a renewable row unused for 7 d + 1 ms is expired, and never revived', async () => {
  const w = world();
  const added = await renewableByClick(w, { ttlMs: grantsModule.STANDING_RENEW_IDLE_MS });
  assert.equal(Date.parse(grantRow(w.db, added.id).expires_at), T0 + grantsModule.STANDING_RENEW_IDLE_MS);

  // Just inside the idle window: still live.
  w.clock.t = T0 + grantsModule.STANDING_RENEW_IDLE_MS - 1;
  assert.equal((await checkGit(w, added.id, { remote_url: GIT_URL_SSH, ref: 'refs/heads/main', sha: SHA_A })).valid, true);

  // 1 ms past it: expired on check (the lazy path persists it) and on consume.
  w.clock.t = T0 + grantsModule.STANDING_RENEW_IDLE_MS + 1;
  const checked = await checkGit(w, added.id, { remote_url: GIT_URL_SSH, ref: 'refs/heads/main', sha: SHA_A });
  assert.equal(checked.valid, false);
  assert.equal(checked.reason, 'expired');
  assert.equal(grantRow(w.db, added.id).state, 'expired');
  const spent = await w.grants.consumeGrant({ id: added.id, callerSessionId: TL });
  assert.equal(spent.ok, false);
  assert.equal(spent.reason, 'expired');
  // A later consume never revives it (no revival).
  assert.equal((await w.grants.consumeGrant({ id: added.id, callerSessionId: TL })).reason, 'expired');
});

test('renewal: two concurrent consumes on a renewable row both succeed (+2 uses)', async () => {
  const w = world();
  const added = await renewableByClick(w, { maxUses: 1 });
  const results = await Promise.all([
    Promise.resolve().then(() => w.grants.consumeGrant({ id: added.id, callerSessionId: TL })),
    Promise.resolve().then(() => w.grants.consumeGrant({ id: added.id, callerSessionId: TL })),
  ]);
  assert.equal(results.filter((entry) => entry.ok).length, 2, 'a renewable row is never consumed out from under a race');
  assert.equal(results.filter((entry) => entry.renewed === true).length, 2);
  assert.equal(grantRow(w.db, added.id).consumed_uses, 2);
  assert.equal(grantRow(w.db, added.id).state, 'active');
});

test('renewal: checkGrant and the already_active answer carry renewable', async () => {
  const w = world();
  const added = await renewableByClick(w);
  const checked = await checkGit(w, added.id, { remote_url: GIT_URL_SSH, ref: 'refs/heads/main', sha: SHA_A });
  assert.equal(checked.valid, true);
  assert.equal(checked.renewable, true);

  // The EM repeats the request: already_active, and it too says the row renews.
  const repeat = await w.grants.requestGrant({
    programId: w.programId, emSessionId: EM, action: 'git_push', standing: true, target: STANDING_TARGET, quote: RENEWABLE_QUOTE,
  });
  assert.equal(repeat.reason, 'already_active');
  assert.equal(repeat.renewable, true);

  // A sha-bound exact row reports renewable:false on both surfaces. It lives OUTSIDE the standing grant's
  // remote+ref: a same remote+ref push is answered with the standing row (covered_by_standing).
  const EXACT_TARGET = { remote_url: GIT_URL_SSH, ref: 'refs/heads/exact-only', sha: SHA_A };
  const exact = await requestGitGrant(w, { target: EXACT_TARGET });
  await approve(w, exact.id);
  assert.equal((await checkGit(w, exact.id, EXACT_TARGET)).renewable, false);
  const exactRepeat = await requestGitGrant(w, { target: EXACT_TARGET });
  assert.equal(exactRepeat.reason, 'already_active');
  assert.equal(exactRepeat.renewable, false);
});

// --- the owner's PENDING card gets "if I approve this, will it renew on use?" ---------

test('renewal: listPendingGrants reports renews_on_use for the owner\'s card', async () => {
  const w = world();
  // 1. an open-ended standing go — the card's no-end-date line belongs on this one.
  const renewable = await w.grants.requestGrant({
    programId: w.programId, emSessionId: EM, action: 'git_push', standing: true,
    target: STANDING_TARGET, quote: RENEWABLE_QUOTE,
  });
  assert.equal(grantRow(w.db, renewable.id).state, 'pending', 'a request is pending, whatever it will become');
  let cards = w.grants.listPendingGrants({ emSessionId: EM });
  assert.equal(cards.find((card) => card.id === renewable.id).renews_on_use, true);

  // 2. a standing go for THIS round only — no no-end-date line.
  const oneRound = await w.grants.requestGrant({
    programId: w.programId, emSessionId: EM, action: 'git_push', standing: true,
    target: STANDING_TARGET, quote: ONE_ROUND_QUOTE,
  });
  cards = w.grants.listPendingGrants({ emSessionId: EM });
  assert.equal(cards.find((card) => card.id === oneRound.id).renews_on_use, false);

  // 3. a sha-bound exact row is never renewable, whatever it says.
  const exact = await requestGitGrant(w);
  cards = w.grants.listPendingGrants({ emSessionId: EM });
  assert.equal(cards.find((card) => card.id === exact.id).renews_on_use, false);

  // 4. the switch off restores today's card (no no-end-date line anywhere).
  const previous = process.env.CTM_PROGRAM_STANDING_RENEWAL;
  process.env.CTM_PROGRAM_STANDING_RENEWAL = '0';
  try {
    cards = w.grants.listPendingGrants({ emSessionId: EM });
    assert.equal(cards.find((card) => card.id === renewable.id).renews_on_use, false);
  } finally {
    if (previous === undefined) delete process.env.CTM_PROGRAM_STANDING_RENEWAL;
    else process.env.CTM_PROGRAM_STANDING_RENEWAL = previous;
  }
  // every card still carries the field (a boolean, never undefined) — the card reads it directly.
  assert.equal(cards.every((card) => typeof card.renews_on_use === 'boolean'), true);
});

// The pending-card answer is the row-only predicate, with no attestation in sight (the row has none yet).
test('renewal: renewsOnApproval is the row-only predicate, and agrees with the card', () => {
  const base = { action: 'git_push', target: { remote_url: GIT_URL_SSH, ref: 'refs/heads/main', standing: true }, quote: RENEWABLE_QUOTE };
  assert.equal(grantsModule.renewsOnApproval(base), true);
  assert.equal(grantsModule.renewsOnApproval({ ...base, quote: ONE_ROUND_QUOTE }), false);
  assert.equal(grantsModule.renewsOnApproval({ ...base, target: { ...GIT_TARGET } }), false, 'a sha-bound target is not standing');
  assert.equal(grantsModule.renewsOnApproval({ ...base, action: 'npm_publish' }), false);
  assert.equal(grantsModule.renewsOnApproval(null), false);
});

// --- pending window, TTL and the owner's decision doors ----
// Ported from the reverted tests/program-grants.test/ split (the relay landing that owned the split was
// auto-reverted on main; these cases live in THIS file until the split returns — see the host file's
// header). One related assertion change lives in the host file.

// The owner-words fixtures (copied from the host file): the fixture's own sha — the owner types the 8-char
// prefix, the grant carries all 40 hex chars.
const QUOTED_SHA = `00000000${'a'.repeat(32)}`;
const OWNER_QUOTE = 'push memda-oss 00000000';
const HUMAN_ROW_TEXT = `${OWNER_QUOTE} please`;
const QUOTED_TARGET = Object.freeze({ remote_url: GIT_URL_SSH, ref: 'refs/heads/main', sha: QUOTED_SHA });
const ROW_AT = new Date(T0).toISOString();

// The injected owner-words reader seam, copied from the host file.
function evidenceDep({ transcriptRows = [], programmaticSubmissions = [], readyTargets = [] } = {}) {
  const calls = [];
  const programIds = [];
  const fn = (emSessionId, sinceIso, programId) => {
    calls.push({ emSessionId, sinceIso });
    programIds.push(programId);
    return { transcriptRows, programmaticSubmissions, readyTargets };
  };
  fn.calls = calls;
  fn.programIds = programIds;
  return fn;
}

// --- the HTTP doors (copied from the host file's HTTP-door fixture) -----------------------------------

function responseRecorder() {
  return {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = String(body || ''); },
  };
}

function jsonReq(payload, { bearer = null, headers = {} } = {}) {
  const req = Readable.from([Buffer.from(JSON.stringify(payload))]);
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json', ...headers };
  if (bearer) req.headers.authorization = `Bearer ${bearer}`;
  return req;
}

function jsonGet({ headers = {}, bearer = null } = {}) {
  const req = Readable.from([]);
  req.method = 'GET';
  req.headers = { ...headers };
  if (bearer) req.headers.authorization = `Bearer ${bearer}`;
  return req;
}

// `Sec-Fetch-*` metadata alone is no longer proof of the
// owner — lib/program/owner-auth.js `ownerAuthOf` refuses it `owner_session_required`. The desktop
// caller is the EXISTING Microsoft owner session (`lib/owner-policy.js` isVerifiedOwner) on its own
// canonical origin, exactly as tests/pending-grant-row.test.js and
// program-grants.test/parts/01-world.js attach it (a test file never imports another test file).
const OWNER_ORIGIN = 'https://ctm.example.com';
function ownerSessionAuth() {
  return {
    authenticated: true, isLoopback: false, source: 'microsoft-owner-session',
    principal: { kind: 'owner' }, ownerSessionId: 'os-1', ownerGeneration: 0, origin: OWNER_ORIGIN,
  };
}
function withOwner(req) {
  req.headers = { origin: OWNER_ORIGIN, ...req.headers };
  req.ctmAuth = ownerSessionAuth();
  return req;
}
function ownerJsonReq(payload) { return withOwner(jsonReq(payload)); }
function ownerGet() { return withOwner(jsonGet()); }

function makeDbModule(w) {
  return {
    db: w.db,
    dbFor: () => w.db,
    getDomainDb: () => w.db,
    programStoreMutate: (op, args) => w.store.mutate(op, args),
    getSetting: (_key, def) => def,
    setSetting: () => {},
    flushWal: () => {},
  };
}

function configureRoutes(w) {
  const dbModule = makeDbModule(w);
  programsApi.configure({ dbModule, grants: w.grants });
  return programsApi._handlers();
}

test('programGrantSetState writes expires_at only when `expiresAt` is present', async () => {
  const w = world();
  const added = await requestGitGrant(w);
  const when = new Date(T0 + 9_999_000).toISOString();
  const res = w.mutate('programGrantSetState', { id: added.id, state: 'active', expiresAt: when, fromStates: ['pending'], updatedAt: new Date(T0).toISOString() });
  assert.equal(res.changes, 1);
  assert.equal(grantRow(w.db, added.id).expires_at, when, 'the present expiresAt writes the column');
  // Absent: the OLD value is left exactly as it was (never COALESCEd to null).
  w.mutate('programGrantSetState', { id: added.id, state: 'active', updatedAt: new Date(T0 + 1).toISOString() });
  assert.equal(grantRow(w.db, added.id).expires_at, when, 'an absent expiresAt does not touch expires_at');
  // The reason column rides the same UPDATE — written when named, untouched when absent, cleared by an explicit null.
  w.mutate('programGrantSetState', { id: added.id, state: 'active', pendingReason: 'owner_afk', updatedAt: new Date(T0 + 2).toISOString() });
  assert.equal(grantRow(w.db, added.id).pending_reason, 'owner_afk', 'a present pendingReason writes the column');
  w.mutate('programGrantSetState', { id: added.id, state: 'active', updatedAt: new Date(T0 + 3).toISOString() });
  assert.equal(grantRow(w.db, added.id).pending_reason, 'owner_afk', 'an absent pendingReason leaves it alone');
  w.mutate('programGrantSetState', { id: added.id, state: 'active', pendingReason: null, updatedAt: new Date(T0 + 4).toISOString() });
  assert.equal(grantRow(w.db, added.id).pending_reason, null, 'an explicit null clears pending_reason');
});

test('the reconcile adds ttl_ms/pending_until/pending_reason to an old program_grants table, idempotently', () => {
  const { PROGRAM_STORE_DDL } = require('../lib/migrations/v64-program-store');
  const { ensureProgramPeerSchema, ENSURE_ONLY_GRANT_COLUMNS } = require('../lib/migrations/v66-program-peer');
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  db.exec(PROGRAM_STORE_DDL); // the OLD table: no ttl_ms/pending_until/pending_reason
  const cols = () => db.prepare('PRAGMA table_info(program_grants)').all().map((c) => c.name);
  for (const [name] of ENSURE_ONLY_GRANT_COLUMNS) assert.equal(cols().includes(name), false, `${name} is absent before the reconcile`);
  ensureProgramPeerSchema({ getDb: () => db });
  for (const [name] of ENSURE_ONLY_GRANT_COLUMNS) assert.equal(cols().includes(name), true, `${name} is added`);
  ensureProgramPeerSchema({ getDb: () => db }); // idempotent: a second run is a no-op, never a throw
  for (const [name] of ENSURE_ONLY_GRANT_COLUMNS) assert.equal(cols().filter((c) => c === name).length, 1, `${name} appears exactly once`);
});

test('a click 3 h after a 2 h-TTL request activates with a full TTL; a second click is idempotent', async () => {
  const w = world();
  const added = await requestGitGrant(w); // the default 2 h TTL
  const row = () => grantRow(w.db, added.id);
  assert.equal(row().state, 'pending');
  assert.equal(Date.parse(row().pending_until), T0 + 24 * 60 * 60 * 1000, 'pending_until is created_at + 24 h');
  assert.equal(Date.parse(row().expires_at), T0 + 24 * 60 * 60 * 1000, 'while pending, expires_at IS the window');
  assert.equal(Number(row().ttl_ms), 2 * 60 * 60 * 1000, 'the requested TTL is stored');

  w.clock.t = T0 + 3 * 60 * 60 * 1000; // the owner clicks 3 h later — a request-time TTL would be dead
  assert.deepEqual(await w.grants.attestOwnerClick({ id: added.id, ownerAuth: { client: 'test' } }), { ok: true });
  assert.equal(row().state, 'active', 'the pending window did not eat the go');
  assert.equal(Date.parse(row().expires_at), w.clock.t + 2 * 60 * 60 * 1000, 'expires_at = now + ttl_ms');

  // The same click again is answered idempotently, not re-opened and not expired.
  assert.deepEqual(await w.grants.attestOwnerClick({ id: added.id }), { ok: true, already: 'active' });
  assert.equal(row().state, 'active');
});

test('a row past its pending window is pending_expired on a click, and absent from both pending surfaces', async () => {
  const { createPendingGrantSummary } = require('../lib/program/pending-grant-summary');
  const w = world();
  const added = await requestGitGrant(w);
  const stale = await requestGitGrant(w, { target: { ...GIT_TARGET, sha: 'e'.repeat(40) } });
  const stale2 = await requestGitGrant(w, { target: { ...GIT_TARGET, sha: '0'.repeat(40) } });
  const summary = createPendingGrantSummary({ db: w.db, now: () => w.clock.t });
  assert.equal(w.grants.listPendingGrants({ emSessionId: EM }).length, 3);
  assert.equal(summary.count(EM), 3);

  w.clock.t = T0 + 25 * 60 * 60 * 1000; // past the 24 h window

  // (1) A click on the stale pending row is settled, and flips it expired.
  assert.deepEqual(await w.grants.attestOwnerClick({ id: added.id }), { ok: false, reason: 'pending_expired', settled: true });
  assert.equal(grantRow(w.db, added.id).state, 'expired');

  // (2) A deny on a stale pending row is the same settled answer.
  assert.deepEqual(await w.grants.denyGrant({ id: stale2.id }), { ok: false, reason: 'pending_expired', settled: true });

  // (3) A row still `pending` in the table past its window is not a card, and not in the summary.
  assert.equal(grantRow(w.db, stale.id).state, 'pending');
  assert.deepEqual(w.grants.listPendingGrants({ emSessionId: EM }), [], 'a pending row past its window is not a card');
  summary.invalidate();
  assert.equal(summary.count(EM), 0, 'the summary omits it too');
});

test('route: an already-decided card answers 200 with `already`; a settled row answers 409 with `settled`', async () => {
  const w = world();
  const added = await requestGitGrant(w);
  const handlers = configureRoutes(w);
  const mint = async (id) => {
    const card = responseRecorder();
    await handlers.handleGetGrantCard(ownerGet(), card, id);
    return JSON.parse(card.body).nonce;
  };
  const decide = async (id, decision, nonce) => {
    const res = responseRecorder();
    await handlers.handlePostGrantDecision(ownerJsonReq({ nonce }), res, id, decision);
    return { status: res.status, body: JSON.parse(res.body) };
  };

  const first = await decide(added.id, 'approve', await mint(added.id));
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { ok: true, id: added.id, state: 'active' });

  // A second approval is 200 with `already` — never a re-open, never a 409.
  const again = await decide(added.id, 'approve', await mint(added.id));
  assert.equal(again.status, 200);
  assert.deepEqual(again.body, { ok: true, id: added.id, already: 'active' });

  // A DENIED row is settled: a later approve is 409 with `settled:true`.
  const pending = await requestGitGrant(w, { target: { ...GIT_TARGET, sha: 'f'.repeat(40) } });
  const denied = await decide(pending.id, 'deny', await mint(pending.id));
  assert.equal(denied.status, 200);
  assert.deepEqual(denied.body, { ok: true, id: pending.id, state: 'denied' });
  const late = await decide(pending.id, 'approve', await mint(pending.id));
  assert.equal(late.status, 409);
  assert.deepEqual(late.body, { ok: false, code: 'denied', settled: true });
});

test('route: forged fetch metadata (no owner session) is refused on both doors and leaves the row pending', async () => {
  const w = world();
  const added = await requestGitGrant(w);
  const handlers = configureRoutes(w);
  const forged = { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' };
  assert.equal(grantRow(w.db, added.id).state, 'pending', 'the card starts pending');

  const card = responseRecorder();
  await handlers.handleGetGrantCard(jsonGet({ headers: forged }), card, added.id);
  assert.equal(card.status, 403, 'the card door refuses forged fetch metadata');
  assert.deepEqual(JSON.parse(card.body), { ok: false, code: 'owner_session_required' });

  const res = responseRecorder();
  await handlers.handlePostGrantDecision(jsonReq({ nonce: 'forged' }, { headers: forged }), res, added.id, 'approve');
  assert.equal(res.status, 403, 'the decision door refuses forged fetch metadata');
  assert.deepEqual(JSON.parse(res.body), { ok: false, code: 'owner_session_required' });

  // The refusal is total: the row never moved off `pending` (no activation, no delivery).
  assert.equal(grantRow(w.db, added.id).state, 'pending');
});

test('the disposition table — consumed is idempotent, revoked/expired are settled, an unknown id is not', async () => {
  const w = world();
  const settled = async (sha, state) => {
    const g = await requestGitGrant(w, { target: { ...GIT_TARGET, sha } });
    w.mutate('programGrantSetState', { id: g.id, state, updatedAt: new Date(T0).toISOString() });
    return g.id;
  };
  const consumed = await settled('a'.repeat(40), 'consumed');
  assert.deepEqual(await w.grants.attestOwnerClick({ id: consumed }), { ok: true, already: 'consumed' }, 'a used-up grant is answered, not re-opened');
  for (const state of ['revoked', 'expired']) {
    const id = await settled(state === 'revoked' ? 'b'.repeat(40) : 'c'.repeat(40), state);
    assert.deepEqual(await w.grants.attestOwnerClick({ id }), { ok: false, reason: state, settled: true }, `${state} is settled`);
    assert.deepEqual(await w.grants.denyGrant({ id }), { ok: false, reason: state, settled: true }, `deny on ${state} is settled too`);
  }
  // The one reason with NO `settled` key — a missing row is a 404, not a decision already made.
  assert.deepEqual(await w.grants.attestOwnerClick({ id: 'g_nope' }), { ok: false, reason: 'grant_not_found' });
  assert.deepEqual(await w.grants.denyGrant({ id: 'g_nope' }), { ok: false, reason: 'grant_not_found' });
});

test('a live standing go covers a later sha push — both report the standing id, no new row', async () => {
  const w = world();
  // A standing go, approved by click (no evidence dep, so it waits and is then clicked active).
  const standing = await w.grants.requestGrant({
    programId: w.programId, emSessionId: EM, action: 'git_push', standing: true,
    target: { remote_url: GIT_URL_SSH, ref: 'refs/heads/main' }, quote: 'go ahead and push the batch, no need to check with me',
  });
  assert.equal(standing.state, 'pending');
  await w.grants.attestOwnerClick({ id: standing.id, ownerAuth: { client: 'test' } });
  assert.equal(grantRow(w.db, standing.id).state, 'active');
  const count = () => w.db.prepare('SELECT COUNT(*) AS n FROM program_grants').get().n;
  const before = count();

  // Two different shas for the SAME remote+ref — a rebase moves the sha, never the authority.
  for (const sha of ['c'.repeat(40), 'd'.repeat(40)]) {
    const covered = await w.grants.requestGrant({
      programId: w.programId, emSessionId: EM, granteeSessionId: TL, action: 'git_push',
      target: { remote_url: GIT_URL_SSH, ref: 'refs/heads/main', sha }, quote: 'push',
    });
    assert.equal(covered.state, 'active', sha);
    assert.equal(covered.reason, 'covered_by_standing', sha);
    assert.equal(covered.id, standing.id, 'the standing row itself is reported');
  }
  assert.equal(count(), before, 'a covered push files nothing — no second pending card');

  // A DIFFERENT ref is not covered — it still mints its own pending proposal.
  const otherRef = await w.grants.requestGrant({
    programId: w.programId, emSessionId: EM, granteeSessionId: TL, action: 'git_push',
    target: { remote_url: GIT_URL_SSH, ref: 'refs/heads/other', sha: 'c'.repeat(40) }, quote: 'push',
  });
  assert.equal(otherRef.state, 'pending', 'a different ref is a different action');
  assert.equal(count(), before + 1);
});

test('the owner-words activation sets expires_at = now + ttl_ms', async () => {
  const dep = evidenceDep({ transcriptRows: [{ text: HUMAN_ROW_TEXT, at: ROW_AT, provenance: 'human', row_ref: 'r' }] });
  const w = world({ ownerEvidence: dep });
  const added = await w.grants.requestGrant({
    programId: w.programId, emSessionId: EM, granteeSessionId: TL, action: 'git_push',
    target: QUOTED_TARGET, quote: OWNER_QUOTE, ttlMs: 3_600_000,
  });
  assert.equal(added.state, 'active', 'the owner\'s words activated it');
  const row = grantRow(w.db, added.id);
  assert.equal(Number(row.ttl_ms), 3_600_000, 'the requested TTL is stored');
  assert.equal(Date.parse(row.expires_at) - T0, 3_600_000, 'expires_at = approval time + ttl_ms');
});

// ==================================================================================================
// FRESH OWNER-WORDS EVIDENCE.
//
// When the owner's words reach the evidence store late, `productionOwnerEvidence` reads a store that
// does not have them yet and the matcher fails rule 1 — handing the EM a bare `quote_not_found`, which
// reads exactly like "the owner never said that". These tests drive the production door with the
// freshness seam stubbed and with the REAL seam over stubbed I/O, so what is
// measured is the door's own contract: ask freshness FIRST, then name the miss.
//
// Ported from the reverted tests/program-grants.test/ split (the RELAY landing that owned the split was
// auto-reverted on main; these cases live in THIS file until the split returns — see the host file's
// header). The two renamed assertions (quote_not_in_transcript / transcript_behind) live in the host
// file, next to the cases they rename.
// ==================================================================================================

// The freshness seam as a stub. It records every (sessionId, options) ask and answers
// whatever the test pinned — so the door's answer can be driven to each of the three misses without a
// provider log, a store or a clock.
function freshnessDep(result = { fresh: true, behind_bytes: 0, import: 'not_needed' }) {
  const calls = [];
  const fn = (sessionId, options) => {
    calls.push({ sessionId, options });
    return typeof result === 'function' ? result(sessionId, options) : result;
  };
  fn.calls = calls;
  return fn;
}

// The PRODUCTION reader (lib/api/programs.js#productionOwnerEvidence) over the real v2 store and the
// real submission ledger, plus the one injected freshness seam (`ensureTranscriptFresh`) — no injected grants,
// so the production dep is used, exactly as the host file's configureProductionRoutes does.
function configureProductionRoutes(w, extra = {}) {
  programsApi.configure({ dbModule: makeDbModule(w), ...extra }); // no injected grants → the production dep is used
  return programsApi._handlers();
}

const V2_INSERT_SQL = `INSERT INTO conversation_text_items_v2
    (stable_key, session_id, turn_id, kind, text, content_hash, provenance, provider, model,
     source_event_digest, provider_message_digest, created_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, '', '', ?)`;

function seedTranscriptRow(db, { stableKey, kind, text, provenance, positionKey, atMs }) {
  db.prepare(V2_INSERT_SQL).run(stableKey, EM, 'turn_1', kind, text, Buffer.alloc(32), provenance, 'claude', atMs);
  db.prepare('INSERT INTO conversation_item_placement_v2 (session_id, stable_key, position_key, visible) VALUES (?, ?, ?, 1)')
    .run(EM, stableKey, positionKey);
}

// Set/restore the runtime bearer around ONE call. The handler reads the bearer synchronously before its
// first await, and `await fn()` keeps the env in place for the whole async body either way.
async function withRuntimeToken(token, fn) {
  const previous = process.env.CTM_TOKEN;
  process.env.CTM_TOKEN = token;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.CTM_TOKEN;
    else process.env.CTM_TOKEN = previous;
  }
}

async function postGrant(w, handlers, body) {
  const res = responseRecorder();
  await withRuntimeToken('the-token', async () => handlers.handlePostGrantRequest(
    jsonReq(body, { bearer: 'the-token' }), res, w.programId));
  return { status: res.status, body: JSON.parse(res.body) };
}

/** The production door over a v2 store, with the freshness seam stubbed and the world seeded "just now". */
function freshWorld({ seed = true, freshness } = {}) {
  const w = world();
  ensureConversationStoreV2(w.db);
  ensureRemoteRelaySchema(w.db);
  const nowMs = Date.now();
  if (seed) {
    seedTranscriptRow(w.db, {
      stableKey: 'sk_owner', kind: 'user_prompt', text: HUMAN_ROW_TEXT, provenance: 'human', positionKey: '0001', atMs: nowMs - 1000,
    });
  }
  const extra = freshness === undefined ? {} : { ensureTranscriptFresh: freshness };
  return { w, nowMs, handlers: configureProductionRoutes(w, extra) };
}

function askGrant(w, handlers, overrides = {}) {
  return postGrant(w, handlers, {
    ctm_session_id: EM, grantee_session_id: TL, action: 'git_push', target: QUOTED_TARGET, quote: OWNER_QUOTE, ...overrides,
  });
}

test('the freshness seam is asked FIRST, and a caught-up store admits the owner\'s row', async () => {
  const fresh = freshnessDep({ fresh: true, behind_bytes: 0, import: 'not_needed' });
  const { w, handlers } = freshWorld({ freshness: fresh });

  const res = await askGrant(w, handlers);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.state, 'active', 'the store was caught up, so the owner\'s own row was admitted');
  assert.equal(res.body.reason, 'ok');
  assert.equal(JSON.parse(grantRow(w.db, res.body.id).attestation_json).row_ref, 'sk_owner');
  // The seam is asked for THIS session, on its own 4 s deadline and under its own reason — and
  // it is asked before any evidence is read (the reader is the production one, bound to the same deps).
  assert.deepEqual(fresh.calls, [{
    sessionId: EM,
    options: { deadlineMs: freshModule.GRANT_EVIDENCE_FRESH_DEADLINE_MS, reason: freshModule.GRANT_EVIDENCE_FRESH_REASON },
  }]);
  assert.equal(freshModule.GRANT_EVIDENCE_FRESH_DEADLINE_MS, 4000);
  assert.equal(freshModule.GRANT_EVIDENCE_FRESH_REASON, 'grant-attest-read-your-writes');
});

test('a store CTM knows is BEHIND answers transcript_behind + the re-check hint — never the bare reason', async () => {
  const fresh = freshnessDep({ fresh: false, behind_bytes: 4096, import: 'deadline' });
  const { w, handlers } = freshWorld({ seed: false, freshness: fresh });

  const res = await askGrant(w, handlers);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.state, 'pending', 'a store CTM could not catch up is never an approval');
  assert.equal(res.body.reason, 'transcript_behind', JSON.stringify(res.body));
  assert.notEqual(res.body.reason, 'quote_not_found', 'the bare matcher reason must never reach the caller');
  assert.ok(res.body.detail.behind_bytes > 0, `behind_bytes must be positive (${JSON.stringify(res.body.detail)})`);
  assert.equal(res.body.detail.import, 'deadline');
  assert.equal(res.body.will_recheck, true, 'the EM is told CTM re-checks by itself');
  assert.equal(res.body.hint, "CTM has not imported this session's latest prompt yet; it re-checks the owner's words automatically when the prompt arrives — do not ask the owner to retype or click.");
  assert.equal(grantRow(w.db, res.body.id).state, 'pending');
});

test('a FRESH store with no matching row answers quote_not_in_transcript and the nearest owner rows', async () => {
  const fresh = freshnessDep({ fresh: true, behind_bytes: 0, import: 'committed' });
  const { w, nowMs, handlers } = freshWorld({ seed: false, freshness: fresh });
  // Five owner-typed rows (oldest first, so the newest three are sk_o5/sk_o4/sk_o3), plus two rows that
  // are NOT the owner — the answer shows at most three, and only the owner's own. sk_o4's text is deliberately
  // longer than PREVIEW_MAX_CHARS, so the truncation is measured rather than assumed.
  const seeded = [
    ['sk_o1', 'user_prompt', 'owner said one', 'human', '0001', nowMs - 5000],
    ['sk_o2', 'user_prompt', 'owner said two', 'human', '0002', nowMs - 4000],
    ['sk_o3', 'user_prompt', 'owner said three', 'human', '0003', nowMs - 3000],
    ['sk_o4', 'user_prompt', `owner said four ${'x'.repeat(120)}`, 'human', '0004', nowMs - 2000],
    ['sk_o5', 'user_prompt', 'owner said five', 'human', '0005', nowMs - 1000],
    ['sk_peer', 'context_note', 'Another Claude session sent a message: unrelated chatter', 'peer', '0006', nowMs - 600],
    ['sk_prog', 'context_note', 'a program update nobody asked for', 'harness_context', '0007', nowMs - 700],
  ];
  for (const [stableKey, kind, text, provenance, positionKey, atMs] of seeded) {
    seedTranscriptRow(w.db, { stableKey, kind, text, provenance, positionKey, atMs });
  }

  const res = await askGrant(w, handlers, { quote: 'push memda-oss cafe0000' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.state, 'pending');
  assert.equal(res.body.reason, 'quote_not_in_transcript', JSON.stringify(res.body));
  assert.equal(res.body.will_recheck, false, 'a fresh store will not change its answer by itself');
  assert.equal(res.body.hint, "No owner prompt in the last 2 hours contains that quote; pass the owner's exact words (see nearest_owner_rows).");
  // window_start is the 2 h clock the reader was judged against, taken at the request (so a few
  // ms after the seed), never a fixed constant.
  const windowStartMs = Date.parse(res.body.detail.window_start);
  assert.ok(Number.isFinite(windowStartMs), `window_start is a timestamp (${JSON.stringify(res.body.detail)})`);
  assert.ok(Math.abs(windowStartMs - (nowMs - grantsModule.OWNER_WORDS_WINDOW_MS)) < 10_000, `window_start is the 2 h window (${res.body.detail.window_start})`);

  const rows = res.body.detail.nearest_owner_rows;
  assert.ok(Array.isArray(rows), JSON.stringify(res.body.detail));
  assert.ok(rows.length > 0 && rows.length <= 3, `at most three owner rows (${JSON.stringify(rows)})`);
  assert.equal(rows.length, 3, 'five owner rows are on hand; the answer shows the newest three');
  assert.equal(rows[0].preview, 'owner said five', 'newest first');
  assert.ok(rows[1].preview.startsWith('owner said four '), rows[1].preview);
  assert.equal(rows[2].preview, 'owner said three');
  for (const row of rows) {
    assert.ok(typeof row.at === 'string' && Number.isFinite(Date.parse(row.at)), `every row names when (${JSON.stringify(row)})`);
    assert.ok(row.preview.length <= 60, `a preview is at most 60 chars (${row.preview.length})`);
  }
  assert.equal(rows[1].preview.length, 60, 'the long preview is TRUNCATED, not dropped');
  assert.equal(JSON.stringify(rows).includes('Another Claude session'), false, 'a relayed peer row is not the owner');
  assert.equal(JSON.stringify(rows).includes('nobody asked for'), false, 'nor is any other non-owner row');
});

test('an import refused under load is reported as refused:<skipped>, stays pending, and never throws', async () => {
  // The REAL seam over stubbed I/O: 200 bytes on disk, 0 committed, and a targeted import the lane
  // refuses under load — exactly the incident's shape, minus the store and the clock.
  const seen = [];
  const ensure = freshModule.createEnsureTranscriptFreshForSession({
    resolveSourceFiles: () => ['/tmp/em-session.jsonl'],
    readCursorOffset: () => 0,
    statSize: () => 200,
    requestImport: (ids, reason, opts) => { seen.push({ ids, reason, opts }); return Promise.resolve({ accepted: false, skipped: 'load_pressure' }); },
  });

  // (1) the seam's own contract.
  assert.deepEqual(await ensure(EM, {}), { fresh: false, behind_bytes: 200, import: 'refused:load_pressure' });
  assert.deepEqual(seen, [{
    ids: ['/tmp/em-session.jsonl'], reason: 'grant-attest-read-your-writes', opts: { priority: 'high', maxContinuationSlices: 4 },
  }], 'the import is asked for at HIGH priority, under this module\'s one reason');

  // (2) ...and the door it feeds: never an activation, never a throw.
  const fresh = freshnessDep(() => ensure(EM, {}));
  const { w, handlers } = freshWorld({ seed: false, freshness: fresh });
  const res = await askGrant(w, handlers);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.state, 'pending', 'a refused import is never an approval');
  assert.equal(res.body.reason, 'transcript_behind');
  assert.equal(res.body.detail.import, 'refused:load_pressure');
  assert.equal(res.body.detail.behind_bytes, 200);
  assert.equal(res.body.will_recheck, true);
  assert.equal(grantRow(w.db, res.body.id).state, 'pending');
});

// ==================================================================================================
// The
// ON-THE-TABLE binding. An owner may approve a git_push with an open-ended phrase; the EM then files a
// STANDING request for that remote+ref. It must bind even though the phrase was not standing wording and
// the proposal was filed AFTER the owner's row. The binding closes both: the new phrases, and a standing request whose remote+ref was
// already ON THE TABLE (a git_push row of this EM's program, before the owner spoke, any state).
// ==================================================================================================

const FUTURE_QUOTE = 'approved for future as well';
const FUTURE_AT = new Date(T0 + 60_000).toISOString();

// The owner-words reader these cases drive: the owner's row is 60 s AFTER T0, so a grant filed at T0 is
// "on the table" and one filed after the words is not.
function futureEvidence(text = FUTURE_QUOTE) {
  return evidenceDep({ transcriptRows: [{ text, at: FUTURE_AT, provenance: 'human', row_ref: 'row_future' }] });
}

/** A prior git_push for R/F, requested by EM at T0 (before the owner's row), left in `state`. */
async function priorPushRow(w, state = 'pending') {
  const prior = await requestGitGrant(w, { quote: 'push the branch please' });
  assert.equal(grantRow(w.db, prior.id).state, 'pending', 'the prior row is a pending proposal filed at T0');
  if (state !== 'pending') w.mutate('programGrantSetState', { id: prior.id, state, updatedAt: new Date(T0).toISOString() });
  return prior;
}

function fileStanding(w, { quote = FUTURE_QUOTE, target = STANDING_TARGET } = {}) {
  return w.grants.requestGrant({
    programId: w.programId, emSessionId: EM, action: 'git_push', standing: true, target, quote,
  });
}

test('a standing request binds "approved for future as well" to the git_push row on the table', async () => {
  for (const state of ['pending', 'consumed']) {
    const w = world({ ownerEvidence: futureEvidence() });
    const prior = await priorPushRow(w, state);
    w.clock.t = T0 + 120_000; // the EM files the standing request AFTER the owner's words
    const standing = await fileStanding(w);
    assert.equal(standing.state, 'active', `${state}: ${JSON.stringify(standing)}`);
    assert.equal(standing.attestation.bound, 'on_table', state);
    assert.equal(standing.attestation.on_table_grant_id, prior.id, state);
    assert.equal(grantRow(w.db, standing.id).state, 'active');
    assert.equal(grantRow(w.db, standing.id).grantee_session_id, grantsModule.standingGrantee(w.programId));
  }
});

test('the same words with nothing on the table stay pending, reason target_not_named', async () => {
  const w = world({ ownerEvidence: futureEvidence() });
  w.clock.t = T0 + 120_000;
  const standing = await fileStanding(w);
  assert.equal(standing.state, 'pending');
  assert.equal(standing.reason, 'target_not_named');
  assert.equal(grantRow(w.db, standing.id).state, 'pending');
});

test('a standing phrase with no GO word stays pending even with a row on the table', async () => {
  const quote = 'for future as well, maybe';
  const w = world({ ownerEvidence: futureEvidence(quote) });
  await priorPushRow(w);
  w.clock.t = T0 + 120_000;
  const standing = await fileStanding(w, { quote });
  assert.equal(standing.state, 'pending');
  assert.equal(standing.reason, 'target_not_named');
});

test('a grant bound on the table by "approved for future as well" is renewable', async () => {
  const w = world({ ownerEvidence: futureEvidence() });
  await priorPushRow(w);
  w.clock.t = T0 + 120_000;
  const standing = await fileStanding(w);
  assert.equal(standing.state, 'active');
  assert.equal(grantsModule.isRenewableStanding(grantsModule.toGrantRow(grantRow(w.db, standing.id))), true,
    'a standing go attested by the owner\'s own open-ended words renews on use');
  assert.equal(grantsModule.renewsOnApproval({
    action: 'git_push', target: { ...STANDING_TARGET, standing: true }, quote: FUTURE_QUOTE,
  }), true);

  // ...and the pending card of the SAME wording (held back by an empty table) reads renews_on_use:true.
  const w2 = world({ ownerEvidence: futureEvidence() });
  w2.clock.t = T0 + 120_000;
  const pending = await fileStanding(w2);
  assert.equal(pending.state, 'pending');
  const card = w2.grants.listPendingGrants({ emSessionId: EM }).find((entry) => entry.id === pending.id);
  assert.equal(card.renews_on_use, true);
});

test('on-table negative: a prior row for a DIFFERENT ref does not put R/F on the table', async () => {
  const w = world({ ownerEvidence: futureEvidence() });
  const other = await requestGitGrant(w, { target: { ...GIT_TARGET, ref: 'refs/heads/other' }, quote: 'push the other branch' });
  assert.equal(grantRow(w.db, other.id).state, 'pending');
  w.clock.t = T0 + 120_000;
  const standing = await fileStanding(w); // R/F is refs/heads/main
  assert.equal(standing.state, 'pending');
  assert.equal(standing.reason, 'target_not_named');
});

test('on-table no self-bind: a request whose OWN row is the only candidate never puts itself on the table', async () => {
  // The owner's row is dated AFTER the request (a stale/clock-skewed read). The request's own row must
  // not be "on the table" for itself — that would be an EM minting standing scope from nothing.
  const late = new Date(T0 + 300_000).toISOString();
  const w = world({ ownerEvidence: evidenceDep({ transcriptRows: [{ text: FUTURE_QUOTE, at: late, provenance: 'human', row_ref: 'r' }] }) });
  w.clock.t = T0 + 120_000;
  const standing = await fileStanding(w);
  assert.equal(standing.state, 'pending');
  assert.equal(standing.reason, 'target_not_named');
});

// --- the pure leaf, probed on shapes the cases above do not name -------------------------------------

test('on-table pure leaf: the canonicalizer decides the on-table match (ssh/https spelling, bare/canonical ref)', () => {
  const candidates = [{
    id: 'g_ssh', action: 'git_push', createdAt: new Date(T0).toISOString(),
    target: { remote_url: 'git@github.com:owner/repo.git', ref: 'refs/heads/main', sha: SHA_A },
  }];
  assert.deepEqual(
    standingBindingModule.onTableBinding({ target: { remote_url: 'https://github.com/Owner/Repo/', ref: 'main' }, ownerAt: FUTURE_AT, candidates }),
    { ok: true, grant_id: 'g_ssh' },
    'two spellings of one repository + a bare/canonical ref are the SAME target',
  );
  // A candidate filed AFTER the owner spoke is never "on the table" (ordering, fail closed).
  assert.deepEqual(
    standingBindingModule.onTableBinding({
      target: { remote_url: GIT_URL_SSH, ref: 'refs/heads/main' }, ownerAt: FUTURE_AT,
      candidates: [{ ...candidates[0], createdAt: new Date(T0 + 90_000).toISOString() }],
    }),
    { ok: false },
  );
  // No usable owner timestamp cannot prove ordering → not on the table.
  assert.deepEqual(
    standingBindingModule.onTableBinding({ target: { remote_url: GIT_URL_SSH, ref: 'refs/heads/main' }, ownerAt: null, candidates }),
    { ok: false },
  );
  // A different remote is a different repository; a non-git_push row is never on the table.
  assert.deepEqual(
    standingBindingModule.onTableBinding({ target: { remote_url: 'git@github.com:owner/other.git', ref: 'refs/heads/main' }, ownerAt: FUTURE_AT, candidates }),
    { ok: false },
  );
  assert.equal(standingBindingModule.onTableCandidate(
    { id: 'g_npm', action: 'npm_publish', createdAt: new Date(T0).toISOString(), target: {} },
    { remote_url: GIT_URL_SSH, ref: 'refs/heads/main' }, Date.parse(FUTURE_AT),
  ), false);
});

test('on-table pure leaf: standingBinding keeps NAMED/READY ahead of the on-table path, and the on-table path needs a go word', () => {
  const candidates = [{
    id: 'g_row', action: 'git_push', createdAt: new Date(T0).toISOString(),
    target: { remote_url: GIT_URL_SSH, ref: 'refs/heads/main', sha: SHA_A },
  }];
  // A NAMED target binds 'standing' — the answer before the on-table path existed — even with a row on the table and no go word.
  assert.deepEqual(standingBindingModule.standingBinding({
    target: { remote_url: GIT_URL_SSH, ref: 'refs/heads/main' }, quoteNorm: 'push to origin main, from now on',
    ownerAt: FUTURE_AT, remoteAliases: ['origin'], candidates,
  }), { ok: true, bound: 'standing' });
  // The READY path is unchanged: a report before the owner spoke still binds 'standing'.
  assert.deepEqual(standingBindingModule.standingBinding({
    target: { remote_url: GIT_URL_SSH, ref: 'refs/heads/main' }, quoteNorm: 'push it, from now on', ownerAt: FUTURE_AT,
    readyTargets: [{ remote_url: GIT_URL_SSH, ref: 'refs/heads/main', created_at: new Date(T0).toISOString() }],
  }), { ok: true, bound: 'standing' });
  // No go word → the on-table path is not offered, even with a matching candidate.
  assert.deepEqual(standingBindingModule.standingBinding({
    target: { remote_url: GIT_URL_SSH, ref: 'refs/heads/main' }, quoteNorm: 'push it, from now on',
    ownerAt: FUTURE_AT, goWord: false, candidates,
  }), { ok: false, reason: 'target_not_named' });
  // A go word + a matching candidate binds on the table, naming the row.
  assert.deepEqual(standingBindingModule.standingBinding({
    target: { remote_url: GIT_URL_SSH, ref: 'refs/heads/main' }, quoteNorm: FUTURE_QUOTE,
    ownerAt: FUTURE_AT, goWord: true, candidates,
  }), { ok: true, bound: 'on_table', grant_id: 'g_row' });
});

test('on-table phrases: the six new phrases read as standing AND open-ended, and the pre-existing negatives stay', () => {
  for (const phrase of ['for future', 'in future', 'going forward', 'from here on', 'every time', 'next time']) {
    assert.equal(grantsModule.standingPhrase(`${phrase} push it`), true, `${phrase} is standing wording`);
    assert.equal(grantsModule.openEndedPhrase(`${phrase} push it`), true, `${phrase} is open-ended`);
  }
  // The pre-existing negative: the bare word "any" must not fire inside "company", and a
  // one-round go is neither.
  assert.equal(grantsModule.standingPhrase('this is a company matter'), false);
  assert.equal(grantsModule.openEndedPhrase('this is a company matter'), false);
  assert.equal(grantsModule.standingPhrase('push both when ready, just do it'), false);
  assert.equal(grantsModule.openEndedPhrase('push both when ready, just do it'), false);
});

// ==================================================================================================
// RE-ATTEST
// WHEN THE WORDS ARRIVE. When the EM files a git_push whose quote is not yet in the v2 store
// (transcript_behind), the request comes back pending — and nothing re-checks it when the owner's row
// is later admitted, so the EM re-asks and mints a second card. The re-attest
// registry fixes that: the miss is stamped, the row re-attests on the import commit or the 15 s backstop tick, and a
// re-attested activation fires the SAME `routeGrantIssued` the request path uses.
//
// Every case below drives the real store over an in-memory handle with a mutable fake clock, and flips
// the owner-words reader BETWEEN the request and the re-attest (the store was behind, then caught up).
// ==================================================================================================

/**
 * The owner-words reader these cases drive: rows + freshness the test flips after the request. The
 * initial state is the incident's — no row yet, and the freshness answer says the store is BEHIND, so the miss
 * maps to `transcript_behind` and is stamped.
 */
function mutableEvidence(initial = {}) {
  const state = {
    transcriptRows: initial.transcriptRows || [],
    programmaticSubmissions: initial.programmaticSubmissions || [],
    freshness: initial.freshness || { fresh: false, behind_bytes: 128, import: 'deadline' },
  };
  const fn = () => ({
    transcriptRows: state.transcriptRows,
    programmaticSubmissions: state.programmaticSubmissions,
    freshness: state.freshness,
  });
  fn.state = state;
  return fn;
}

/** The stored quote's own human row, admitted "now" — what the store looks like once it caught up. */
function ownerRowNow(w) {
  return { text: HUMAN_ROW_TEXT, at: new Date(w.clock.t).toISOString(), provenance: 'human', row_ref: 'sk_owner' };
}

function fileQuotedGrant(w, overrides = {}) {
  return requestGitGrant(w, { quote: OWNER_QUOTE, target: QUOTED_TARGET, ...overrides });
}

test('a transcript_behind request activates when the owner row is later admitted, and routeGrantIssued fires', async () => {
  const evidence = mutableEvidence();
  const issued = [];
  const w = world({ ownerEvidence: evidence, routeGrantIssued: (grant) => { issued.push(grant); return []; } });

  const req = await fileQuotedGrant(w);
  assert.equal(req.state, 'pending', JSON.stringify(req));
  assert.equal(req.reason, 'transcript_behind', 'the store was behind, so the miss is named');
  // The rule-(1) miss is stamped through ONE programGrantSetState write.
  assert.equal(grantRow(w.db, req.id).pending_reason, 'transcript_behind');
  assert.deepEqual(issued, [], 'nothing is delivered while the words are missing');

  // The store catches up: the owner's own row now carries the quote.
  evidence.state.transcriptRows = [ownerRowNow(w)];
  evidence.state.freshness = { fresh: true, behind_bytes: 0, import: 'committed' };

  const out = await w.grants.reattestPendingForSession(EM);
  assert.equal(out.length, 1, JSON.stringify(out));
  assert.equal(out[0].id, req.id);
  assert.equal(out[0].state, 'active', 'the stored quote + standing flag re-attest to active');
  assert.equal(grantRow(w.db, req.id).state, 'active');
  assert.equal(issued.length, 1, 'a re-attested activation fires the SAME routeGrantIssued');
  assert.equal(issued[0].id, req.id);
});

test('past created_at + OWNER_WORDS_WINDOW_MS the row is no longer re-attested and pending_reason is cleared', async () => {
  const evidence = mutableEvidence();
  const issued = [];
  const w = world({ ownerEvidence: evidence, routeGrantIssued: (grant) => { issued.push(grant); return []; } });
  const req = await fileQuotedGrant(w);
  assert.equal(grantRow(w.db, req.id).pending_reason, 'transcript_behind');

  // The owner's words arrive — but only AFTER the 2 h owner-words window has closed.
  w.clock.t = T0 + grantsModule.OWNER_WORDS_WINDOW_MS + 1000;
  evidence.state.transcriptRows = [ownerRowNow(w)];
  evidence.state.freshness = { fresh: true, behind_bytes: 0, import: 'committed' };

  const out = await w.grants.reattestPendingForSession(EM);
  assert.equal(out.length, 1, JSON.stringify(out));
  assert.equal(out[0].reason, 'window_closed');
  assert.equal(grantRow(w.db, req.id).state, 'pending', 'past the window the row is never re-attested');
  assert.equal(grantRow(w.db, req.id).pending_reason, null, 'the dead pending_reason is cleared to null');
  assert.deepEqual(issued, [], 'a dead window is never an activation');
  // ...and a second pass finds nothing left to re-attest (the reason is gone).
  assert.deepEqual(await w.grants.reattestPendingForSession(EM), []);
});

test('the backstop tick is armed only while a stamped row is inside its window, and disarms when none is', async (t) => {
  const w = world({ ownerEvidence: mutableEvidence(), routeGrantIssued: () => [] });
  const tick = w.grants.reattestTick;
  t.after(() => tick.disarmTick());
  assert.equal(tick.tickIntervalMs, 15000, 'GRANT_REATTEST_TICK_MS');
  assert.equal(tick.hasArmedTimer(), false, 'nothing qualifies before any request');
  assert.equal(tick.armTick(), false, 'arming is a no-op while no row qualifies');
  assert.equal(tick.hasArmedTimer(), false, 'no timer exists when nothing qualifies');

  // The miss stamp arms the tick.
  const req = await fileQuotedGrant(w);
  assert.equal(grantRow(w.db, req.id).pending_reason, 'transcript_behind');
  assert.equal(tick.hasArmedTimer(), true, 'the stamp arms the backstop tick');

  // Push the clock past the window: a tick run finds nothing left and disarms the timer.
  w.clock.t = T0 + grantsModule.OWNER_WORDS_WINDOW_MS + 1000;
  await tick.runTickOnce();
  assert.equal(tick.hasArmedTimer(), false, 'a tick that finds nothing left disarms the timer');
  assert.equal(tick.hasArmedTimer(), false, 'and it stays unarmed');
});

test('a re-attest whose only evidence is programmatic stays pending programmatic_match (rule 3 holds)', async () => {
  const evidence = mutableEvidence();
  const issued = [];
  const w = world({ ownerEvidence: evidence, routeGrantIssued: (grant) => { issued.push(grant); return []; } });
  const req = await fileQuotedGrant(w);
  assert.equal(req.state, 'pending');

  // The store catches up with a HUMAN row carrying the quote — but a ledger entry could have produced it.
  evidence.state.transcriptRows = [ownerRowNow(w)];
  evidence.state.programmaticSubmissions = [{ text: HUMAN_ROW_TEXT, at: w.clock.t, ownerDevice: false }];
  evidence.state.freshness = { fresh: true, behind_bytes: 0, import: 'committed' };

  const out = await w.grants.reattestPendingForSession(EM);
  assert.equal(out.length, 1, JSON.stringify(out));
  assert.equal(out[0].state, 'pending');
  assert.equal(out[0].reason, 'programmatic_match', 'rule 3 is untouched by the re-attest path');
  assert.equal(grantRow(w.db, req.id).state, 'pending');
  assert.deepEqual(issued, [], 'a programmatic-only row is never an approval');
});

test('re-attest flag off: CTM_GRANT_REATTEST=0 means no stamp-driven tick and no re-attest', async (t) => {
  const previous = process.env.CTM_GRANT_REATTEST;
  process.env.CTM_GRANT_REATTEST = '0';
  t.after(() => {
    if (previous === undefined) delete process.env.CTM_GRANT_REATTEST;
    else process.env.CTM_GRANT_REATTEST = previous;
  });
  const evidence = mutableEvidence();
  const w = world({ ownerEvidence: evidence, routeGrantIssued: () => [] });
  const tick = w.grants.reattestTick;
  t.after(() => tick.disarmTick());

  const req = await fileQuotedGrant(w);
  assert.equal(req.state, 'pending');
  assert.equal(grantRow(w.db, req.id).state, 'pending');
  assert.equal(tick.hasArmedTimer(), false, 'flag off: the stamp does not arm the tick');

  // Even with the owner's row admitted, a re-attest pass is a no-op.
  evidence.state.transcriptRows = [ownerRowNow(w)];
  evidence.state.freshness = { fresh: true, behind_bytes: 0, import: 'committed' };
  assert.deepEqual(await w.grants.reattestPendingForSession(EM), [], 'flag off: re-attestation never runs');
  assert.equal(grantRow(w.db, req.id).state, 'pending');
});

// --- unlisted shapes: the trigger path and the re-entrancy guard -----------------------------------

test('re-attest unlisted: noteConversationAdmitted re-attests only the sessions with a stamped row, and never runs while the flag is off', async (t) => {
  const reattestModule = require('../lib/program/grant-reattest');
  const evidence = mutableEvidence();
  const w = world({ ownerEvidence: evidence, routeGrantIssued: () => [] });
  t.after(() => w.grants.reattestTick.disarmTick());
  await fileQuotedGrant(w);

  // The module-level trigger delegates to the instance grants.js bound (the ONE production publication).
  assert.equal(reattestModule.hasProductionGrantReattest(), true, 'the grants surface binds the production registry');

  // A session with no awaiting grant is skipped; the EM's session is re-attested.
  evidence.state.transcriptRows = [ownerRowNow(w)];
  evidence.state.freshness = { fresh: true, behind_bytes: 0, import: 'committed' };
  const before = await reattestModule.noteConversationAdmitted(['sess-with-nothing']);
  assert.deepEqual(before, [], 'a session waiting on nothing does no work');
  const admitted = await reattestModule.noteConversationAdmitted([EM]);
  assert.equal(admitted.length, 1);
  assert.equal(admitted[0].state, 'active');

  // Flag off: the same trigger is a no-op even for a stamped row.
  const w2 = world({ ownerEvidence: mutableEvidence(), routeGrantIssued: () => [] });
  t.after(() => w2.grants.reattestTick.disarmTick());
  const req2 = await fileQuotedGrant(w2);
  assert.equal(grantRow(w2.db, req2.id).pending_reason, 'transcript_behind');
  const previous = process.env.CTM_GRANT_REATTEST;
  process.env.CTM_GRANT_REATTEST = '0';
  t.after(() => {
    if (previous === undefined) delete process.env.CTM_GRANT_REATTEST;
    else process.env.CTM_GRANT_REATTEST = previous;
  });
  assert.deepEqual(await reattestModule.noteConversationAdmitted([EM]), [], 'flag off: the import trigger does nothing');
  assert.equal(grantRow(w2.db, req2.id).state, 'pending');
});

test('re-attest unlisted: a grants surface built with no delivery seam never takes over the production registry', async (t) => {
  const reattestModule = require('../lib/program/grant-reattest');
  const evidence = mutableEvidence();
  const issued = [];
  const deliverable = world({ ownerEvidence: evidence, routeGrantIssued: (grant) => { issued.push(grant); return []; } });
  t.after(() => deliverable.grants.reattestTick.disarmTick());
  const req = await fileQuotedGrant(deliverable);
  assert.equal(grantRow(deliverable.db, req.id).pending_reason, 'transcript_behind');

  // A seam-less surface, exactly as lib/object-attestation.js#storeReaders and
  // lib/api/permissions.js#pushGrantsSurface build one. Both run in production, and
  // last-bind-wins would leave trigger (a) pointing at a registry whose `routeGrantIssued` is null:
  // the re-attest would activate the row and never tell the lane.
  const reader = world({ ownerEvidence: mutableEvidence() });
  t.after(() => reader.grants.reattestTick.disarmTick());

  // Trigger (a) must still reach the deliverable surface: it is the one that can tell the lane.
  evidence.state.transcriptRows = [ownerRowNow(deliverable)];
  evidence.state.freshness = { fresh: true, behind_bytes: 0, import: 'committed' };
  const out = await reattestModule.noteConversationAdmitted([EM]);
  assert.equal(out.length, 1, JSON.stringify(out));
  assert.equal(out[0].state, 'active');
  assert.equal(grantRow(deliverable.db, req.id).state, 'active');
  assert.equal(issued.length, 1, 'the deliverable surface stays the production registry');
});

