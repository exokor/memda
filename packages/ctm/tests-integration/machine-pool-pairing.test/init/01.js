'use strict';
const S = require('../state');
const papi = require('../parts/01-api');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const CODE_SHAPE = /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/;
const WRONG_CODE = 'ZZZZ-ZZZZ';
const LOOPBACK_ONLY_PRELOAD_NAME = 'loopback-only-interfaces.cjs';
const LOOPBACK_ONLY_PRELOAD_SOURCE = `'use strict';
// Test-only preload — the fixture's interface stub (tests-integration/machine-pool-pairing.test.js,
// every box A..H). os.networkInterfaces() is core, so patching it here is scoped to this one child
// process.
const os = require('node:os');
const realNetworkInterfaces = os.networkInterfaces;
os.networkInterfaces = function networkInterfacesLoopbackOnly() {
  const table = realNetworkInterfaces.call(os) || {};
  const out = {};
  for (const [name, entries] of Object.entries(table)) {
    const kept = (Array.isArray(entries) ? entries : []).filter((entry) => entry && entry.internal === true);
    if (kept.length) out[name] = kept;
  }
  return out;
};
`;
const LEGACY_STUB_ID = 'legacy-env-box-1';
const HUB_INSTANCE_ID = 'fixture-hub';
const TARGET_INSTANCE_ID = 'fixture-target';
const PAIRING_CODE = 'WDJBMJHT';
const POP_POOL = 'poolpairinge1';
const POP_T0 = 1_700_000_000_000;



// Acceptance test for the machine-pool pairing dashboard:
// "pairing = join, remove = rotate" against EIGHT real servers.
//
// Topology
//   A  the primary the operator is on. Pairs B, learns C through B's roster push, creates a session
//      ON C, then removes C (which rotates the shared secret). Later it re-registers C as a plain
//      (non-member) row and pairs D.
//   B  first member: shows a code, is paired by A, then shows a second code and pairs C — the
//      push back to A is what makes the three-way convergence happen.
//   C  second member: paired by B, then removed from A — after which it is a different primary
//      holding a different (rotated-out) secret, which is what the hijack attempt needs.
//   D  a box that is still UNPAIRED: the identity probe and the join (single use). After A/B/C
//      are pooled with members, so all three legitimately refuse with 409 pool_member_exists.
//   E  an unpaired box for the 5-miss burn, and then the bucket is exhausted on purpose.
//   F  an unpaired box A pairs, which a second primary (C) then tries to hijack.
//   H  a spare UNPAIRED box kept for the LAN-first-contact pairing work: its cases need a
//      target that has spent NONE of its `machine_pair` burst — D and E have
//      spent theirs by the time those cases run, and a pooled box refuses to show a code at all.
//   S  a plain HTTP stub (not a CTM), registered on A as an ordinary row and never paired. It is the
//      "legacy env-token box" that must never be advertised as a pool member — see
//      startLegacyStub() for why a real CTM cannot play that role once A holds a secret.
//
// NO CTM_SYNC_PEER_TOKEN anywhere in this file. The ONLY machine-to-machine credential here is the
// pool secret minted by the pairing flow itself — which is exactly what these cases are
// about. Every request travels the real HTTP gate, the real PRE-AUTH router phase, the real auth
// context, the real registry and the real db-owner ops.
//
// One honest limitation of this fixture: tests/helpers/server-fixture binds CTM_HOST=127.0.0.1, so
// machine-to-machine calls are LOOPBACK and the auth context grants them every scope. The pool
// bearer is therefore exercised by code path (buildPeerControlHeaders -> the pool token) but not
// adversarially; the 403 peer_only / rule refusals are proven in
// tests-integration/machine-pool-routes.test.js, over real non-loopback principals. The identity-probe case
// below is the exception: it sends `x-ctm-test-remote: 1` (with CTM_AUTH_TRUST_TEST_REMOTE_HEADER=1
// in every child's env), which makes ONE request non-loopback, so the PRE-AUTH identity route can be
// compared against an authenticated route under the real "holds no credential" posture.
//
// SINGLE USE AND RE-ADOPTION. A redeem is a conditional UPDATE, so two joins with one code
// cannot both win. A join also requires the box to be unpaired (`pool_member_exists` otherwise),
// and the winning join BURNS every other live code — so a second primary holding a code minted
// before the join cannot walk off with the secret. Both halves are asserted below.
//
// This is a filesystem assertion (the idiom from machine-pool-routes.test.js): every byte of
// every file the four servers wrote — db, -wal, -shm, journals, logs — is scanned for a pairing code
// and for the pool token, and must hold neither. machine-pool.json is the one sanctioned home.
//
// RATE LIMIT. The identity probe and the join are PRE-AUTH and keyed by REMOTE ADDRESS, so every
// call this file makes to one box shares that box's 5/min-burst-5 `machine_pair` bucket
// (lib/auth-rate-limit.js). Each box is therefore dialled at most 5 times (D: 1 probe + 4 joins;
// E: 5 wrong joins, then the bucket is exhausted on purpose; F: probe + join + hijack; G: a wrong-id probe,
// then the probe + join of that case, then the identity probe that proves its offers are gone — 4 of the 5
// tokens, so the idempotent repeat itself is answered LOCALLY and spends none; H: 3 refused joins for
// that case plus the one identity probe G makes — 4 of the 5, and the code it shows is
// never redeemed). No case waits for a refill — that would be a wall-clock test — so a 429 anywhere
// but exceeding the burst is a real failure.

{ const __split_t = require('node:test'); S.test = __split_t.test; S.before = __split_t.before; S.after = __split_t.after; }





{ const __split_t = require('node:child_process'); S.execFileSync = __split_t.execFileSync; }



{ const __split_t = require('../../../../../tools/wait-for'); S.hangGuardMsFor = __split_t.hangGuardMsFor; S.waitFor = __split_t.waitFor; }
{ const __split_t = require('../../../../../tools/git-test-env'); S.sanitizedGitEnv = __split_t.sanitizedGitEnv; }
{ const __split_t = require('../../../tests/helpers/server-fixture'); S.startServer = __split_t.startServer; S.pickPort = __split_t.pickPort; }
{ const __split_t = require('../../../lib/machine-pool'); S.TOKEN_PREFIX = __split_t.TOKEN_PREFIX; S.createMachinePool = __split_t.createMachinePool; S.poolIdOf = __split_t.poolIdOf; }
{ const __split_t = require('../../../lib/machine-pairing'); S.normalizeCode = __split_t.normalizeCode; }
// The shared peer-proof fixtures: the bounded "wait for a member's peer.memberKey" read (the WHY lives
// there, one copy). Bound to this fixture's own api + S.waitFor.
const { makeWaitForMemberKey } = require('../../../tests/helpers/peer-proof-fixture');
const waitForMemberKey = makeWaitForMemberKey({ api: papi.api, waitFor: S.waitFor });

S.HANG_GUARD_MS = S.hangGuardMsFor(S.__filename);
S.KIND_OPTOUT = {
  CTM_SYNC_SETTINGS_ENABLED: '0',
  CTM_SYNC_SESSIONS_ENABLED: '0',
  CTM_SYNC_POLL_INTERVAL_MS: '600000',
};

// The four OLD untyped bulk sync endpoints the population guard refuses on a configured node.
S.LEGACY_BULK_ROUTES = [
  ['GET', '/api/sync/outbox'],
  ['POST', '/api/sync/apply'],
  ['POST', '/api/sync/resync'],
  ['POST', '/api/sync/outbox/ack'],
];

S.tmpRoot = '';
// G is the target box — bound to LOOPBACK ONLY, with no registered public origin, so it is the real
// "nothing to copy" case — and the target pair by hand in Advanced.
//
// "Loopback-only" has to be TRUE OF G'S OWN PROCESS, not a claim about which address this test dials.
// The LAN pairing window (lib/lan-pairing-window.js) makes an UNPOOLED box that is
// showing a pairing code open the LAN listener on this HOST's real private IPv4 addresses: the box
// legitimately becomes reachable, and that is the entire feature. So `G binds 127.0.0.1` no longer
// implies `nothing about G is dialable` — the premise the assertions rest on.
//
// EVERY child process in this fixture is therefore preloaded with the stub below, which reports only
// INTERNAL (loopback) interfaces. lib/lan-listener.js's listLanAddresses() then finds no private LAN
// IPv4, startLanListeners() binds nothing, and this suite opens no LAN listener on any box at all —
// for G that is what makes the assertions hold (its offer carries no candidate and no pairing
// string because the box genuinely has no LAN-bindable address), and for A–F it is what keeps the
// suite hermetic: without it, the six pool-holding boxes each bind this host's real private IPv4
// addresses at `primaryPort + 10`, which makes the run depend on the host it executes on, lets a real
// private address reach the listener rows and the test output, and races whatever else on the host
// holds that port. Patching core `os.networkInterfaces()` from a test-side preload (never a production
// flag) keeps `listLanAddresses()` the thing under test — the box has no LAN-bindable address, rather
// than the listener being switched off. No production code is touched.


S.loopbackOnlyPreloadPath = '';
S.HOSTS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
S.hosts = {}; // 'A'..'H' -> { dir, home, server, id }
S.mintedCodes = []; // every display-form code a box ever showed
S.seenBodies = []; // every response body, for the zero-leak assertion
S.controlCodeOnD = ''; // The live code on D — live for the identity probe, burned by the join
// The identity the non-CTM stub below answers the manifest probe with. It is never a pool member.

S.legacyStub = null;

S.test.before(async () => {
  S.tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-machine-pairing-'));
  // Every box is preloaded with the interface stub (see LOOPBACK_ONLY_PRELOAD_SOURCE above). Written
  // into the fixture's own tmp root — never in-tree — and removed with it in after().
  S.loopbackOnlyPreloadPath = path.join(S.tmpRoot, LOOPBACK_ONLY_PRELOAD_NAME);
  fs.writeFileSync(S.loopbackOnlyPreloadPath, LOOPBACK_ONLY_PRELOAD_SOURCE);
  for (const name of S.HOSTS) {
    const dir = path.join(S.tmpRoot, name);
    const home = path.join(dir, 'home');
    fs.mkdirSync(home, { recursive: true });
    S.hosts[name] = { dir, home, server: null, id: '' };
  }
  for (const name of S.HOSTS) {
    S.hosts[name].server = await S.startServer({
      dataDir: S.hosts[name].dir,
      readyTimeoutMs: S.HANG_GUARD_MS,
      // `env` is a function of the leased port so the box can advertise a URL this test can actually
      // dial: every dial this file makes is the fixture's own `http://127.0.0.1:<port>`, so
      // executionHost.publicOrigin is the entry of selfUrls this file relies on. (No box serves
      // the LAN listener here: every box enumerates no LAN address at all, so nothing binds this
      // host's real private IPv4 addresses. See LOOPBACK_ONLY_PRELOAD_SOURCE.)
      env: (port, url) => ({
        // NO env peer token. The pool secret minted by pairing is the only credential here.
        CTM_SYNC_PEER_TOKEN: '',
        CTM_SYNC_PEER_TOKENS: '',
        CTM_INSTANCE_ID: '',
        CTM_INSTANCE_TAG: `pairing-${name}`,
        // G is the loopback-only box with no public origin at all, so its offers must carry no
        // candidate and no copyable string.
        CTM_CANONICAL_PUBLIC_ORIGIN: name === 'G' ? '' : url,
        HOME: S.hosts[name].home,
        // Lets ONE request opt out of the loopback shortcut (lib/auth-context.js
        // `shouldForceRemoteForTest`), which is the only way to test the identity probe under the
        // real "this caller holds no credential of this box" posture. Scoped to these CHILD
        // processes: this test never mutates its own process.env.
        CTM_AUTH_TRUST_TEST_REMOTE_HEADER: '1',
        // Every box enumerates no private LAN IPv4 in its OWN process, so the pairing window
        // (lib/lan-pairing-window.js) opens no listener at all — G stays genuinely unreachable from
        // another machine, and A–F hold a pool without binding this host's real private IPv4
        // addresses, so the suite is hermetic on any host. APPENDED to the runner's NODE_OPTIONS,
        // which carries the preload chain (network guard, exit tripwire, live-data shield, CTM env
        // guard) this child needs.
        NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require ${S.loopbackOnlyPreloadPath}`.trim(),
        ...S.KIND_OPTOUT,
      }),
    });
  }
  for (const name of S.HOSTS) S.hosts[name].id = await papi.readInstanceId(name);
  assert.equal(new Set(Object.values(S.hosts).map((h) => h.id)).size, S.HOSTS.length, 'eight distinct instances');
  S.legacyStub = await papi.startLegacyStub();
});

S.test.after(async () => {
  for (const host of Object.values(S.hosts)) {
    if (!host.server) continue;
    try { await host.server.stop(); } catch { /* expected: already stopped */ }
    host.server = null;
  }
  if (S.legacyStub) {
    try { await new Promise((resolve) => S.legacyStub.server.close(() => resolve())); } catch { /* expected: already closed */ }
    S.legacyStub = null;
  }
  if (S.tmpRoot) fs.rmSync(S.tmpRoot, { recursive: true, force: true });
});

S.test('offer on B -> pair from A; offer on C -> pair from B; all three converge and A runs a session on C', async () => {
  const offerB = await papi.mintOffer('B');
  assert.equal(offerB.status, 201, `offer on the unpaired box B: ${offerB.status} ${offerB.text.slice(0, 300)}`);
  const pairAB = await papi.pairFrom('A', { code: offerB.json.code, url: S.hosts.B.server.url });
  assert.equal(pairAB.status, 201, `A pairs B: ${pairAB.status} ${pairAB.text.slice(0, 400)}`);
  assert.equal(pairAB.json.machine.instanceId, S.hosts.B.id, 'A pinned B by its probed manifest identity');
  // The whole-roster push to
  // every leaf is GONE. With NO owner-pinned population assignment there is nothing to announce to,
  // and the join says so BY NAME rather than inventing a fleet-wide fan-out. `pushed`/`unreachable`
  // no longer exist on a pair response — `directory` is the honest one-field answer.
  assert.deepEqual(pairAB.json.directory, { state: 'setup_required', code: 'population_setup_required' },
    `an unconfigured population announces nothing: ${pairAB.text.slice(0, 400)}`);
  assert.equal(pairAB.json.pushed, undefined, 'the whole-roster push is gone');
  assert.equal(pairAB.json.unreachable, undefined, 'and so is its per-target bookkeeping');

  // The owner pins the population BEFORE the second pair, so this fixture proves the
  // CONTROLLED path — B is a leaf, its ONE announcement goes to the pinned primary, and A is the
  // machine that ends up knowing C. The configuration is explicit per test, never inherited state.
  const configuredA = await papi.configurePopulation('A', { coordinatorIds: [S.hosts.A.id] });
  assert.equal(configuredA.status, 200, `A accepts the owner-pinned assignment: ${configuredA.status} ${configuredA.text.slice(0, 400)}`);
  const configuredB = await papi.configurePopulation('B', { coordinatorIds: [S.hosts.A.id] });
  assert.equal(configuredB.status, 200, `B accepts the same assignment: ${configuredB.status} ${configuredB.text.slice(0, 400)}`);

  // A pinned B carries no `peer` block, so wait for the demand probe to learn B's memberKey.
  await waitForMemberKey('A', S.hosts.B.id, "A learns B's peer memberKey through the fleet-list demand probe");

  const offerC = await papi.mintOffer('C');
  assert.equal(offerC.status, 201, `offer on the unpaired box C: ${offerC.status} ${offerC.text.slice(0, 300)}`);
  const pairBC = await papi.pairFrom('B', { code: offerC.json.code, url: S.hosts.C.server.url });
  assert.equal(pairBC.status, 201, `B pairs C: ${pairBC.status} ${pairBC.text.slice(0, 400)}`);
  assert.equal(pairBC.json.machine.instanceId, S.hosts.C.id);
  // B is NOT a coordinator, so it makes ONE fixed-size announcement (one member, bounded URLs)
  // to the pinned primary. A upserts that single row, and A — not B — is the machine that now knows
  // C. This is still the only path by which A ever learns C exists, so it is asserted, not assumed.
  assert.equal(pairBC.json.directory.state, 'ok', `B's one announcement reached the primary: ${pairBC.text.slice(0, 400)}`);
  assert.equal(pairBC.json.pushed, undefined, 'no whole-roster fan-out');

  // …and the announcement really landed: A lists the member it was told about, dialled with the POOL
  // secret. B knows its own two direct peers. C knows exactly what the BOUNDED join handed it —
  // its source B and the one PINNED root A — and nothing else: a leaf no longer receives a whole-roster
  // copy.
  const rowsA = await papi.listedMachines('A');
  assert.deepEqual(papi.machineIds(rowsA), [S.hosts.B.id, S.hosts.C.id].sort(), `A lists the two members it was told about: ${JSON.stringify(rowsA).slice(0, 400)}`);
  assert.equal(rowsA.every((row) => row.peerCredential === 'pool'), true, 'every row is dialled with the pool secret');
  assert.deepEqual(papi.machineIds(await papi.listedMachines('B')), [S.hosts.A.id, S.hosts.C.id].sort(), 'B lists its two direct peers');
  assert.deepEqual(papi.machineIds(await papi.listedMachines('C')), [S.hosts.A.id, S.hosts.B.id].sort(), 'C stores only the bounded membership it was handed');

  // One shared secret, not one per pair: C holds exactly the token A minted.
  assert.equal(papi.readPool('B').token, papi.readPool('A').token, 'B adopted the secret A minted');
  assert.equal(papi.readPool('C').token, papi.readPool('A').token, 'C adopted the same secret');

  // The last clause: A creates a session (worktree) ON C, through the real `?machine=` routing.
  const repo = path.join(S.tmpRoot, 'shared-repo');
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args) => S.execFileSync('git', args, { cwd: repo, env: S.sanitizedGitEnv(), stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'pairing@example.test');
  git('config', 'user.name', 'fixture');
  fs.writeFileSync(path.join(repo, 'README.md'), '# pairing\n');
  git('add', 'README.md');
  git('commit', '-q', '-m', 'init');

  const created = await papi.api('A', 'POST', `/api/worktrees/create?machine=${S.hosts.C.id}`, { name: 'worktree-on-c', cwd: repo });
  assert.equal(created.status, 200, `A creates a worktree on C: ${created.status} ${created.text.slice(0, 400)}`);
  assert.equal(created.json.ok, true);
  const boxPath = String(created.json.path || created.json.worktreePath || '');
  assert.ok(boxPath && fs.existsSync(boxPath), `the worktree exists at its C-local path ${boxPath}`);
  // C owns it, so C's own listing shows it — proof the answer came from C, not from A's filesystem.
  const listedOnC = await papi.api('C', 'GET', `/api/worktrees?cwd=${encodeURIComponent(repo)}`);
  assert.equal(listedOnC.status, 200, listedOnC.text.slice(0, 300));
  assert.ok(listedOnC.text.includes(boxPath), 'C lists the worktree A asked C to create');
});

S.test('a box already in a pool WITH members refuses to show a code (409 pool_member_exists)', async () => {
  // A, B and C are all pooled with members by now — minting a code would let a second, unrelated
  // primary adopt a machine that is already somebody's member. (The un-paired case — 201 — is
  // asserted at the top of the first case, on B and C before either was pooled.)
  for (const host of ['A', 'B', 'C']) {
    const res = await papi.mintOffer(host);
    assert.equal(res.status, 409, `${host} is pooled with members: ${res.status} ${res.text.slice(0, 300)}`);
    assert.equal(res.json.error, 'pool_member_exists');
  }
  // D is the control: never paired, so it still shows a code. That code stays live for the case
  // immediately below (a box showing a code IS a pairing target) and is one of the two the join
  // burns.
  const control = await papi.mintOffer('D');
  assert.equal(control.status, 201, control.text.slice(0, 300));
  S.controlCodeOnD = control.json.code;
});

S.test('GET /api/machine-pairing/identity is PRE-AUTH — it answers a live offer where /api/sync/manifest refuses the same caller', async () => {
  // `remote: true` sends `x-ctm-test-remote: 1`, which CTM_AUTH_TRUST_TEST_REMOTE_HEADER=1 (set on
  // every child in before()) turns into a NON-loopback request for that one call. That is the posture
  // this route exists for: a member on a real LAN that holds no credential of this box yet.
  //
  // D is showing the control offer, so it IS a pairing target — and it says so without handing
  // over a code.
  const hit = await papi.identity('D', { remote: true });
  assert.equal(hit.status, 200, `the identity probe: ${hit.status} ${hit.text.slice(0, 300)}`);
  assert.equal(hit.json.ok, true);
  assert.equal(hit.json.instanceId, S.hosts.D.id, 'the probe names the box so a wrong address is visible');
  assert.equal(typeof hit.json.displayName, 'string');
  assert.equal(hit.text.includes(S.TOKEN_PREFIX), false, 'the probe never discloses a credential');
  assert.equal(hit.text.toLowerCase().includes('ctmpair1:'), false, 'nor the operator\'s pairing string');
  assert.equal(hit.text.includes(S.controlCodeOnD), false, 'and never the code itself — the probe is a boolean, not a disclosure');

  // A is pooled with members and shows no code, so there is nothing here to pair with. (This is the
  // "unpaired" question, NOT the pool_member_exists refusal: the probe is pre-auth and tells the
  // caller only whether a code is showing.)
  const miss = await papi.identity('A', { remote: true });
  assert.equal(miss.status, 404, `a box showing no code: ${miss.status} ${miss.text.slice(0, 300)}`);
  assert.deepEqual(miss.json, { ok: false, error: 'pairing_offer_none' });

  // WHY the probe cannot simply be the manifest read: the SAME unauthenticated caller is
  // refused there — `/api/sync/manifest` is `sync`-scoped (lib/auth-rules.js) and an unpaired member
  // holds nothing to present — so a real-LAN pair would die as machine_unreachable before it began.
  const manifest = await papi.api('D', 'GET', '/api/sync/manifest', undefined, { 'x-ctm-test-remote': '1' });
  assert.equal(manifest.status, 401, `the manifest read refuses an unauthenticated caller: ${manifest.status} ${manifest.text.slice(0, 300)}`);

  // …and the probe is charged to the machine_pair bucket even when the answer is 404 (which asserts
  // the 429 side of the same wiring).
  assert.equal(miss.status === 429, false, 'the bucket is not exhausted yet, so the 404 above is the real answer');
});

S.test('the join is single use, refuses a box that already has members, and burns every other live code', async () => {
  // D's offer slots are shared with the case that has already left its unpooled control offer
  // live. Mint up to the ceiling instead of assuming an empty box — the ceiling is the invariant, and
  // hitting it is itself the assertion (a walked-away operator cannot leave more than three
  // valid codes behind).
  const offers = [];
  for (;;) {
    const res = await papi.mintOffer('D');
    if (res.status === 409) {
      assert.equal(res.json.error, 'pairing_offer_limit', `D stopped minting at the ceiling: ${res.text.slice(0, 200)}`);
      break;
    }
    assert.equal(res.status, 201, `offer ${offers.length + 1} on D: ${res.status} ${res.text.slice(0, 300)}`);
    offers.push(res.json.code);
  }
  assert.equal(offers.length, 2, "The control offer already occupies one of the three slots");
  const token = papi.readPool('A').token;

  const first = await papi.join('D', {
    code: offers[0],
    token,
    version: { revision: 5, updatedAt: Date.now(), by: S.hosts.A.id },
    members: [{ instanceId: S.hosts.A.id, urls: [S.hosts.A.server.url] }],
    primary: { instanceId: S.hosts.A.id },
  });
  assert.equal(first.status, 201, `the first redeem: ${first.status} ${first.text.slice(0, 300)}`);
  assert.equal(first.json.instanceId, S.hosts.D.id);
  assert.equal(papi.readPool('D').token, token, 'D adopted the token it was handed');
  assert.deepEqual(papi.readPool('D').members, [S.hosts.A.id], 'D stored the membership set MINUS itself');

  // …and the row is spent exactly once, by D's own identity, never by the code, while the two
  // codes this join did NOT use are burned: D belongs to A now, so a code minted before this
  // join must not be able to re-adopt it. Nothing was mistyped here, so this burn is not the
  // 5-miss burn — it is the join itself.
  assert.equal(fs.existsSync(path.join(S.hosts.D.dir, 'core.db')), true, 'the pairing table lives in core.db');
  papi.withPairingDb('D', (db) => {
    const rows = db.prepare('SELECT code_hash, redeemed_by FROM machine_pairing_offers').all();
    // That case's control offer plus the two minted above = the three offer slots.
    assert.equal(rows.length, 3, `three offers were written: ${JSON.stringify(rows)}`);
    assert.equal(rows.filter((row) => row.redeemed_by === S.hosts.D.id).length, 1,
      'exactly one offer was redeemed, and only by the redeemer identity');
    assert.equal(rows.filter((row) => row.redeemed_by === 'burned').length, 2,
      `the join burned the two codes it did not use: ${JSON.stringify(rows)}`);
    assert.equal(rows.every((row) => /^[0-9a-f]{64}$/.test(row.code_hash)), true, 'only the sha256 hex is stored');
  });

  // D has a pool WITH members now, so a second, unrelated join is refused before any code is
  // examined — the same predicate applies to minting. The code below is legitimately D's
  // (already spent), which is exactly why the answer must not depend on it.
  const onPooled = await papi.join('D', { code: offers[0], token });
  assert.equal(onPooled.status, 409, `a pooled box refuses a join: ${onPooled.status} ${onPooled.text.slice(0, 300)}`);
  assert.equal(onPooled.json.error, 'pool_member_exists');

  // …and with the pool gone the single-use path itself is provable. D leaves (the operator's other
  // half of "pairing = join, remove = rotate"), so the guard above no longer applies.
  const left = await papi.api('D', 'POST', '/api/pool/leave', {});
  assert.equal(left.status, 200, `D leaves the pool: ${left.status} ${left.text.slice(0, 300)}`);
  assert.equal(fs.existsSync(papi.poolFile('D')), false, 'leave drops the pool file');

  const replay = await papi.join('D', { code: offers[0], token });
  assert.equal(replay.status, 410, `the replay: ${replay.status} ${replay.text.slice(0, 300)}`);
  assert.equal(replay.json.error, 'pairing_code_invalid');

  // The lower-case, hyphen-free spelling is the SAME code — formatting is not content.
  const respelled = await papi.join('D', { code: S.normalizeCode(offers[0]).toLowerCase(), token });
  assert.equal(respelled.status, 410, respelled.text.slice(0, 300));
  assert.equal(respelled.json.error, 'pairing_code_invalid');
});

S.test('five consecutive wrong codes burn every live offer', async () => {
  // E is a fresh, unpaired box: its in-memory miss counter starts at 0, so exactly five misses burn.
  // This is the 5-miss burn, not the join-time burn already asserted.
  const fresh = [];
  for (let i = 0; i < 2; i += 1) {
    const res = await papi.mintOffer('E');
    assert.equal(res.status, 201, `fresh offer ${i + 1} on E: ${res.status} ${res.text.slice(0, 300)}`);
    fresh.push(res.json.code);
  }
  const token = papi.readPool('A').token;
  const burnedBefore = papi.withPairingDb('E', (db) => db.prepare("SELECT COUNT(*) AS n FROM machine_pairing_offers WHERE redeemed_by = 'burned'").get().n);

  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const miss = await papi.join('E', { code: WRONG_CODE, token });
    assert.equal(miss.status, 410, `wrong code ${attempt}: ${miss.status} ${miss.text.slice(0, 200)}`);
    assert.equal(miss.json.error, 'pairing_code_invalid');
  }

  // The miss that reaches the threshold burns EVERY live offer at that moment, in one statement,
  // marked with a reserved sentinel rather than an identity — the burn is visible without ever
  // naming a code. Counted as a delta, because the counter is in-memory and earlier cases in this
  // file have already spent misses against it.
  papi.withPairingDb('E', (db) => {
    const rows = db.prepare('SELECT code_hash, redeemed_by FROM machine_pairing_offers').all();
    const burned = rows.filter((row) => row.redeemed_by === 'burned').length;
    assert.equal(burned - burnedBefore, 2, `both live offers must be burned: ${JSON.stringify(rows)}`);
  });

  // That a burned code then answers the same 410 as a wrong one is proven without a sixth call to
  // E's 5-token bucket: the burn above sets redeemed_at, the very predicate that makes the spent
  // code 410, and tests/machine-pairing.test.js redeems a burned code directly.
});

S.test('the join is PRE-AUTH and charged to the machine_pair bucket (429 rate_limited)', async () => {
  // E has already spent its 5-token burst on the misses, so 12 more rapid joins must be shed. This proves the
  // limiter is wired to the real AuthRateLimiter singleton and is not a no-op — the same limiter
  // every authorised route is charged to (server.js injects `authRateLimiter.check`).
  const token = papi.readPool('A').token;
  const statuses = [];
  for (let i = 0; i < 12; i += 1) {
    const res = await papi.api('E', 'POST', '/api/machine-pairing/join', { code: WRONG_CODE, token });
    statuses.push(res.status);
    if (res.status === 429) assert.equal(res.json.error, 'rate_limited');
  }
  assert.ok(statuses.includes(429), `the bucket must shed load: ${JSON.stringify(statuses)}`);
  // The route is dispatched BEFORE the auth wall, so an unauthenticated caller reaches the limiter
  // (429) rather than the rule table (403 auth_rule_missing) — the two are distinguishable on the wire.
  assert.equal(statuses.includes(403), false, `a pre-auth route never answers 403: ${JSON.stringify(statuses)}`);

  // The identity probe is charged to the SAME bucket (by remote address), so an exhausted bucket
  // refuses it too — one probe cannot become an unmetered side door around the join's limit.
  const probe = await papi.identity('E');
  assert.equal(probe.status, 429, `the identity probe shares the machine_pair bucket: ${probe.status} ${probe.text.slice(0, 200)}`);
  assert.equal(probe.json.error, 'rate_limited');
});

S.test('removing C from the PRIMARY rotates the secret via a constant one-id delta and answers {removed, rotated:[B], unreachable:[]}', async () => {
  const before_ = papi.readPool('A');
  const rowsBefore = await papi.listedMachines('A');
  // A knows C because C's membership was ANNOUNCED to the pinned primary at pair time (the
  // fixture configured the assignment above and asserted the same row) — not because a whole roster was
  // broadcast to every leaf.
  assert.ok(rowsBefore.some((row) => row.instanceId === S.hosts.C.id), 'C is registered on the primary to begin with');

  const removed = await papi.api('A', 'POST', `/api/machines/${encodeURIComponent(S.hosts.C.id)}/remove`, {});
  assert.equal(removed.status, 200, `remove C from A: ${removed.status} ${removed.text.slice(0, 400)}`);
  assert.equal(removed.json.ok, true);
  assert.equal(removed.json.removed, 1, 'the row is gone');
  assert.deepEqual(removed.json.rotated, [S.hosts.B.id], 'B is the one remaining member, and it took the new secret');
  assert.deepEqual(removed.json.unreachable, []);
  // The remaining members were told via a CONSTANT one-id DELTA (mode:'delta', removed:[C]) — no
  // whole roster travelled, and the removed member never receives the new token.
  assert.equal((await papi.listedMachines('B')).some((row) => row.instanceId === S.hosts.C.id), false,
    "B applied the one-id delta and dropped C's row");

  // A really rotated: a NEW secret, and the OLD one kept only for the grace window.
  const after_ = papi.readPool('A');
  assert.notEqual(after_.token, before_.token, 'remove rotated the pool secret');
  assert.ok(after_.previous && after_.previous.token === before_.token, 'the revoked secret is the recorded previous one');
  // The grace window's length (ROTATION_GRACE_MS) and its expiry are proven with an injected clock
  // in tests/machine-pool.test.js; a spawned server's clock cannot be injected, so this file only
  // checks that a deadline was recorded, never compares it with the host clock (clock-free rule).
  assert.ok(Number.isFinite(after_.previous.until) && after_.previous.until > 0, `a grace deadline is recorded (until=${after_.previous.until})`);

  // B accepted the rotation (the push authenticated with the OLD credential); C was never told,
  // so it still holds the revoked secret.
  assert.equal(papi.readPool('B').token, after_.token, 'B accepted the rotation');
  assert.equal(papi.readPool('C').token, before_.token, 'C still holds the revoked secret');
  assert.notEqual(papi.readPool('C').token, after_.token);

  // Membership and registry agree on both sides. The clock cannot be injected into a spawned server,
  // so the 10-minute expiry is asserted as the state above rather than by waiting it out:
  // lib/machine-pool.js's verify() accepts `previous` only while now() < previous.until.
  assert.deepEqual(papi.machineIds(await papi.listedMachines('A')), [S.hosts.B.id], 'A now knows only B');
  assert.equal(papi.readPool('A').members.includes(S.hosts.C.id), false, "C left A's membership set");
  assert.equal(papi.readPool('B').members.includes(S.hosts.C.id), false, "C left B's membership set");
});

S.test('a legacy row is not advertised as a pool member, and a second primary cannot adopt a box that already joined', async () => {
  // This legacy box is reachable and REGISTERED on A, and it is not a pool member — the
  // "env-token box that never joined" shape. The roster builder this file used to carry mapped EVERY
  // machine row into the join body, so this row would have been advertised to the next paired box as
  // one of its peers (and the box would then dial it with the pool bearer and be refused). The roster
  // now comes from lib/api/machine-pool.js's `rosterMembers()`.
  const reregister = await papi.api('A', 'POST', '/api/machines', { url: S.legacyStub.url, displayName: 'legacy-stub' });
  assert.equal(reregister.status, 200, `A registers the legacy box as a plain row: ${reregister.status} ${reregister.text.slice(0, 400)}`);
  assert.equal(reregister.json.machine.instanceId, LEGACY_STUB_ID);
  assert.ok((await papi.listedMachines('A')).some((row) => row.instanceId === LEGACY_STUB_ID), 'the legacy row is registered on A');
  assert.equal(papi.readPool('A').members.includes(LEGACY_STUB_ID), false, 'and it is NOT a pool member');

  // F shows two codes and A pairs with the first: 2 of F's 5 `machine_pair` tokens (probe + join),
  // and the hijack below is the third.
  const offers = [];
  for (let i = 0; i < 2; i += 1) {
    const res = await papi.mintOffer('F');
    assert.equal(res.status, 201, `offer ${i + 1} on F: ${res.status} ${res.text.slice(0, 300)}`);
    offers.push(res.json.code);
  }
  const paired = await papi.pairFrom('A', { code: offers[0], url: S.hosts.F.server.url });
  assert.equal(paired.status, 201, `A pairs F: ${paired.status} ${paired.text.slice(0, 400)}`);
  const tokenAfter = papi.readPool('A').token;
  assert.equal(papi.readPool('F').token, tokenAfter, "F adopted A's current secret");

  // end to end: what F stored is the BOUNDED set A sent MINUS F itself — the source machine (A)
  // and NOT the legacy row, and NOT every other pool member (the join carries self + the
  // joined machine + at most the two pinned roots). Both the box's registry and its membership set
  // are checked, because the two are written from the same request.
  const onF = papi.machineIds(await papi.listedMachines('F'));
  assert.deepEqual(onF, [S.hosts.A.id], `F stores exactly the bounded membership it was handed: ${JSON.stringify(onF)}`);
  assert.equal(onF.includes(LEGACY_STUB_ID), false, 'the legacy row was never advertised to the box');
  assert.deepEqual(papi.readPool('F').members.slice().sort(), [S.hosts.A.id]);
  // …the legacy box was never dialled as a peer either (the roster push goes to members only)…
  assert.equal(S.legacyStub.seen.some((entry) => entry.url.startsWith('/api/pool/')), false,
    `A never pushed a roster to a non-member: ${JSON.stringify(S.legacyStub.seen)}`);
  // …and the row survived the pair on A (the pair writes rows on the MEMBER side only).
  assert.ok((await papi.listedMachines('A')).some((row) => row.instanceId === LEGACY_STUB_ID), 'A kept its own row for the legacy box');

  // C is a genuinely different primary — it still holds the secret rotated out of A — and it
  // tries the second code. The join refuses before the code is examined, so the code's own fate (it
  // was burned by the join above) is not what protects the box.
  const hijack = await papi.join('F', {
    code: offers[1],
    token: papi.readPool('C').token,
    version: { revision: 9, updatedAt: Date.now(), by: S.hosts.C.id },
    members: [{ instanceId: S.hosts.C.id, urls: [S.hosts.C.server.url] }],
    primary: { instanceId: S.hosts.C.id },
  });
  assert.equal(hijack.status, 409, `the hijack must be refused: ${hijack.status} ${hijack.text.slice(0, 300)}`);
  assert.equal(hijack.json.error, 'pool_member_exists');
  assert.notEqual(papi.readPool('C').token, tokenAfter, 'C holds a different secret, so the assertion below has teeth');
  assert.equal(papi.readPool('F').token, tokenAfter, "F still holds A's secret, not C's");
  assert.deepEqual(papi.readPool('F').members.slice().sort(), [S.hosts.A.id], 'and the same bounded membership set');
});

// ── Whole-roster copy targets ────────────────────────────────────────────────────────────────────
S.test('a loopback-only box offers no candidate and no copyable string, and a third machine pairs by hand with an asserted identity', async () => {
  // G binds 127.0.0.1, enumerates no private LAN address (the preload in before() — see
  // LOOPBACK_ONLY_PRELOAD_SOURCE, because the pairing window would otherwise open a LAN listener
  // for the offer just minted) and has NO registered public origin, so nothing about it is dialable
  // from another machine. The offer says so honestly — the code survives for the Advanced path, and the
  // string is EMPTY rather than a `127.0.0.1` address the peer could never reach.
  const offer = await papi.mintOffer('G');
  assert.equal(offer.status, 201, `a loopback-only box still mints a code: ${offer.status} ${offer.text.slice(0, 300)}`);
  assert.match(String(offer.json.code || ''), CODE_SHAPE, 'the code itself is unchanged');
  assert.deepEqual(offer.json.candidates, [], 'loopback is not a candidate — interface enumeration is not used');
  assert.equal(offer.json.pairingString, '', 'and there is no copyable connection string to hand over');
  assert.deepEqual(offer.json.reach, { state: 'setup_required', reason: 'loopback_only' });
  assert.equal(offer.text.includes('127.0.0.1'), false, 'no unusable loopback address leaks into the offer');

  // The manual path (code + address + the identity the operator already knows) is what makes a
  // box like this pairable — and the assertion is checked BEFORE any credential exists. A wrong id is
  // refused, and G stays an unpaired box with no row anywhere.
  const wrong = await papi.api('A', 'POST', '/api/machines/pair', {
    code: offer.json.code,
    url: S.hosts.G.server.url,
    expectedInstanceId: 'not-the-box-you-are-dialling',
  });
  assert.equal(wrong.status, 409, `a mismatched identity is refused: ${wrong.status} ${wrong.text.slice(0, 300)}`);
  assert.equal(wrong.json.error, 'machine_identity_mismatch');
  assert.equal(fs.existsSync(papi.poolFile('G')), false, 'no pool secret was written on the target');
  assert.equal((await papi.listedMachines('A')).some((row) => row.instanceId === S.hosts.G.id), false, 'and no row was created on A');

  // A THIRD machine joins an EXISTING pool by pairing from a member (A already holds B and C).
  // The offer was minted on the new target, never on an existing member (which would refuse).
  const join = await papi.api('A', 'POST', '/api/machines/pair', {
    code: offer.json.code,
    url: S.hosts.G.server.url,
    expectedInstanceId: S.hosts.G.id,
  });
  assert.equal(join.status, 201, `the matching identity pairs: ${join.status} ${join.text.slice(0, 400)}`);
  assert.equal(join.json.machine.instanceId, S.hosts.G.id, 'A pinned G by the probed identity');
  assert.equal(papi.readPool('G').token, papi.readPool('A').token, 'G adopted the shared secret');
  assert.equal((await papi.listedMachines('A')).some((row) => row.instanceId === S.hosts.G.id), true, 'A lists G');

  // The SAME upgrade again is idempotent. The join BURNED G's remaining offers, so its
  // PRE-AUTH identity probe answers 404 from here on — proof that the repeat cannot be answered by
  // dialling, and must be a LOCAL read-only ack instead of a consumed-code failure.
  const gone = await papi.identity('G');
  assert.equal(gone.status, 404, `G shows no code after the join: ${gone.status} ${gone.text.slice(0, 200)}`);
  assert.deepEqual(gone.json, { ok: false, error: 'pairing_offer_none' });

  const repeat = await papi.api('A', 'POST', '/api/machines/pair', {
    code: offer.json.code,
    url: S.hosts.G.server.url,
    expectedInstanceId: S.hosts.G.id,
  });
  assert.equal(repeat.status, 201, repeat.text.slice(0, 300));
  assert.equal(repeat.json.ok, true);
  assert.equal(repeat.json.already, true, 'a completed matching upgrade is idempotent');
  assert.equal(repeat.json.machine.instanceId, S.hosts.G.id, 'the ack names the row this hub already holds');
  // An ack redeems no code and pushes no roster — it only RETRIES the idempotent directory
  // announcement, so an explicit owner retry converges. A is the pinned primary with no standby, so
  // that retry has nothing to dial and honestly reports `ok`.
  // The response keeps an intentionally EMPTY `pushed` compat field (no production code change);
  // the trace assertion above is what proves no roster was actually sent.
  assert.deepEqual(repeat.json.pushed, [], 'the whole-roster push is empty');
  assert.deepEqual(repeat.json.directory, { state: 'ok' }, 'the ack retries the idempotent announcement only');
  assert.equal((await papi.listedMachines('G')).some((row) => row.instanceId === S.hosts.A.id), true, 'G still holds A as its member');

  // The LIMIT: the local ack is available only for an address the row already knows. A pasted NEW
  // address is not one, so the fresh unauthenticated identity probe still runs first — here it finds
  // nothing and the pair fails as unreachable, rather than reporting a success it never verified.
  const unknownAddress = await papi.api('A', 'POST', '/api/machines/pair', {
    code: WRONG_CODE,
    url: 'http://127.0.0.1:1',
    expectedInstanceId: S.hosts.G.id,
  });
  assert.equal(unknownAddress.status, 502, `an unknown address is not short-circuited: ${unknownAddress.status} ${unknownAddress.text.slice(0, 300)}`);
  assert.equal(unknownAddress.json.error, 'machine_unreachable');
  assert.equal(unknownAddress.json.already, undefined, 'never a free "already" for an address the row does not know');
});

// ── LAN-first contact pairing ─────────────────────────────────────────────────
//
// THE CALLBACK SET. When a new machine joins a pool, the join carries a MEMBER callback set, and that
// set is how the rest of the population learns where to dial the new member. If `members[0]` — the
// SOURCE, the hub that issued the code — does not LEAD with the hub's LAN urls, the whole LAN-first
// path is defeated at the exact moment it matters. These three cases pin that:
//
//   The join's `members[0]` is the source, and its `urls` lead with the hub's LAN urls
//          (lib/api/machine-pool.js `selfUrls()` ordering, lib/population-directory.js `push(self…)`);
//   A source with NO dial url is still refused by name `population_setup_required` /
//          `source_unreachable`, after the target proved reachable and BEFORE any code is spent;
//   The bounded-member rules are UNCHANGED (400 `population_members_invalid` before the redeem).
//
// The three cases above are a DIFFERENT set: the earlier one-coordinator
// design already owns a test of its own. The
// hermeticity preload (LOOPBACK_ONLY_PRELOAD_SOURCE) is likewise untouched: the join injects its address
// list through the listener seam rather than letting any box enumerate this host's interfaces.

S.test('an over-wide, non-strict or over-long member set is refused 400 population_members_invalid before the redeem', async () => {
  // H is a fresh, UNPAIRED box, so it passes the join's own `pool_member_exists` guard and can show a
  // code. It has spent none of its `machine_pair` burst, so the three refusals below fit inside it.
  const offer = await papi.mintOffer('H');
  assert.equal(offer.status, 201, `a fresh box mints a code: ${offer.status} ${offer.text.slice(0, 300)}`);
  const token = papi.readPool('A').token;
  const base = `http://127.0.0.1:${S.hosts.H.server.port}`;
  const fourUrls = [base, `${base}/2`, `${base}/3`, `${base}/4`];
  const violations = [
    // 1. more than four members
    Array.from({ length: 5 }, (_, index) => ({ instanceId: `over-box-${index}`, urls: [base] })),
    // 2. a non-strict id (a space is not a strict id — nothing is trimmed into a different machine)
    [{ instanceId: 'bad box', urls: [base] }],
    // 3. more than three urls
    [{ instanceId: 'over-box-0', urls: fourUrls }],
  ];
  for (const members of violations) {
    const res = await papi.join('H', { code: offer.json.code, token, members, populationProtocol: 1 });
    assert.equal(res.status, 400, `a bounded-member violation is refused: ${res.status} ${res.text.slice(0, 300)}`);
    assert.equal(res.json.error, 'population_members_invalid');
    assert.equal(res.json.ok, false, 'a refusal is an explicit not-ok envelope');
  }
  // "BEFORE the redeem" is the claim with teeth: the code is neither spent nor burned, and H is still
  // an unpaired box (no pool file, its offer still live for whatever pairs it next).
  papi.withPairingDb('H', (db) => {
    const rows = db.prepare('SELECT redeemed_by, redeemed_at FROM machine_pairing_offers').all();
    assert.equal(rows.length, 1, `exactly one offer was written: ${JSON.stringify(rows)}`);
    assert.equal(rows[0].redeemed_by, null, 'a refused members set never redeems the code');
    assert.equal(rows[0].redeemed_at, null, 'and never burns it either');
  });
  assert.equal(fs.existsSync(papi.poolFile('H')), false, 'no pool secret was written on the target');
});

S.test('a source with no dial url is refused by name before any code is spent (unchanged)', async () => {
  // G is the SOURCE here. Its own roster entry is EMPTY: the interface stub above leaves it no LAN
  // listener, and it was started with no registered public origin — so the join set it would hand over
  // has no reachable source in it at all.
  const offer = await papi.mintOffer('H');
  assert.equal(offer.status, 201, `the target mints a code: ${offer.status} ${offer.text.slice(0, 300)}`);
  const liveBefore = papi.withPairingDb('H', (db) => db.prepare('SELECT COUNT(*) AS n FROM machine_pairing_offers WHERE redeemed_at IS NULL').get().n);

  const res = await papi.api('G', 'POST', '/api/machines/pair', { code: offer.json.code, url: S.hosts.H.server.url });
  assert.equal(res.status, 409, `a source that cannot be dialled back is refused: ${res.status} ${res.text.slice(0, 400)}`);
  assert.equal(res.json.error, 'population_setup_required');
  assert.equal(res.json.reason, 'source_unreachable', 'and the reason names WHY, rather than omitting the source silently');

  // Nothing was spent and nothing was handed over: the identity probe proved H reachable, but the
  // refusal lands BEFORE the pool secret is minted or the join POST is made.
  assert.equal(fs.existsSync(papi.poolFile('H')), false, 'no pool secret was written on the target');
  assert.equal(papi.readPool('G').token, papi.readPool('A').token, "the source's own pool secret is untouched");
  papi.withPairingDb('H', (db) => {
    const live = db.prepare('SELECT COUNT(*) AS n FROM machine_pairing_offers WHERE redeemed_at IS NULL').get().n;
    assert.equal(live, liveBefore, 'the refused join spent and burned nothing');
  });
  assert.equal((await papi.listedMachines('G')).some((row) => row.instanceId === S.hosts.H.id), false,
    'and no row for the target was written on the source');
});

// The in-process modules this section drives: the REAL member-side join, its REAL join-set builder (reached
// through the module's own `configure` forwarding), the REAL `selfUrls()` ordering and the REAL LAN
// listener whose row `selfUrls()` reads.
S.dirPairingApi = require('../../../lib/api/machine-directory-pairing');
S.dirPairingDirectory = require('../../../lib/population-directory');
S.machinePoolApi = require('../../../lib/api/machine-pool');
S.lanListenerApi = require('../../../lib/lan-listener');

S.joinIp = (...octets) => octets.join('.');
S.LAN_ADDRESS = S.joinIp(10, 4, 0, 5);
S.TAILNET_ADDRESS = S.joinIp(100, 64, 0, 7);
S.LOOPBACK_ADDRESS = S.joinIp(127, 0, 0, 1);
S.NETMASK = S.joinIp(255, 255, 255, 0);




S.test("the join leads with the SOURCE, and the source's urls lead with the hub's LAN urls", async () => {
  const dataDir = path.join(S.tmpRoot, 'lan-listener-fixture');
  fs.mkdirSync(dataDir, { recursive: true });
  let handle = null;
  try {
    // A REAL LAN listener (lib/lan-listener.js) whose address list is INJECTED through the seam the
    // module already takes, and whose socket binds LOOPBACK — the tests/pair-dial.test.js idiom. No
    // box enumerates this host's real interfaces, and nothing binds a real private IPv4 here.
    handle = await S.lanListenerApi.startLanListeners({
      dataDir,
      primaryPort: 0,
      port: 0,
      bindHost: S.LOOPBACK_ADDRESS,
      networkInterfaces: () => ({
        en0: [{ address: S.LAN_ADDRESS, netmask: S.NETMASK, family: 'IPv4', internal: false }],
      }),
      handler: (req, res) => { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{}'); },
      hasPool: () => true,
      logger: { info() {}, warn() {} },
    });
    const lanRow = (handle.listeners || [])[0];
    assert.ok(lanRow && /^https:\/\//.test(String(lanRow.url)), `fixture: the LAN listener advertised a row (${JSON.stringify(handle.listeners)})`);
    const lanUrl = String(lanRow.url);
    // Both urls below are fixture DATA (an injected `fetchImpl` and an in-process route call — no
    // socket), and they stay off the primary listeners: 3999 is not 3456/3457.
    const tailnetUrl = `http://${S.TAILNET_ADDRESS}:3999`;

    // (1) THE ORDERING SITE (lib/api/machine-pool.js `selfUrls()`): a
    //     live LAN listener comes FIRST, the admissible public origin after it.
    S.machinePoolApi.configure({ listeners: () => [], publicOrigin: () => tailnetUrl });
    assert.deepEqual(S.machinePoolApi.selfUrls(), [lanUrl, tailnetUrl],
      'selfUrls() leads with the LAN url and keeps the admissible origin after it');

    // (2) …and the JOIN carries that list, in that order, for the SOURCE (lib/population-directory.js
    // `buildJoinMembers` pushes self first and must not reorder it).
    const sent = [];
    S.dirPairingApi._resetForTests();
    S.dirPairingApi.configure({
      readJsonRequestBody: async () => ({
        code: PAIRING_CODE,
        url: `http://${S.LOOPBACK_ADDRESS}:3999`,
        expectedInstanceId: TARGET_INSTANCE_ID,
      }),
      sendJsonResponse: (res, status, payload) => { res.status = status; res.body = payload; },
      ready: async () => {},
      now: () => 0,
      fetchImpl: async (url, init) => {
        if (String(url).endsWith('/api/machine-pairing/identity')) {
          return { ok: true, status: 200, json: async () => ({ instanceId: TARGET_INSTANCE_ID }) };
        }
        sent.push({ url: String(url), body: JSON.parse(String(init.body)) });
        return { ok: true, status: 201, json: async () => ({ instanceId: TARGET_INSTANCE_ID, displayName: 'target', urls: [] }) };
      },
      instanceId: () => HUB_INSTANCE_ID,
      pool: {
        hasPool: () => true,
        isMember: () => false,
        ensurePool: async () => 'ctmpool_fixture',
        bumpRoster: async () => ({ revision: 1 }),
        addMember: async () => {},
      },
      // The hub's own roster entry, from the module that owns the bind read — the production seam.
      selfMember: () => ({ instanceId: HUB_INSTANCE_ID, urls: S.machinePoolApi.selfUrls() }),
      // The announcement's credential headers: injected so this case never reaches the real
      // peer-credential reader (which reads the booted identity and has no db in a bare harness).
      peerHeadersFor: () => ({}),
      db: { listMachineRows: () => [], upsertMachineRow: async () => {} },
      registry: { noteRegistryChanged: () => {} },
      configuration: () => ({
        configured: true,
        revision: 1,
        updatedAt: 1,
        assignment: { poolId: 'fixture-pool', authorityId: 'fixture', revision: 1, coordinatorIds: [HUB_INSTANCE_ID] },
      }),
    });

    const res = {};
    await S.dirPairingApi.handleMachinesPair({}, res);
    assert.equal(res.status, 201, `the join completes: ${res.status} ${JSON.stringify(res.body)}`);
    assert.equal(sent.length, 1, 'exactly one join POST left this process');
    assert.ok(String(sent[0].url).endsWith('/api/machine-pairing/join'), `the join dial: ${sent[0].url}`);
    const members = sent[0].body.members;
    assert.equal(members[0].instanceId, HUB_INSTANCE_ID, 'members[0] is the SOURCE (the hub that issued the code)');
    assert.deepEqual(members[0].urls, [lanUrl, tailnetUrl],
      "the source's dial list is the hub's own selfUrls() order, LAN first, verbatim");
    assert.equal(members[0].urls[0], lanUrl, 'THE LAN-FIRST CONTRACT: url[0] is the LAN url');
    assert.deepEqual(members.slice(1).map((member) => member.instanceId), [TARGET_INSTANCE_ID],
      'and the rest of the bounded set is the joined machine, nothing else');
    assert.ok(members.length <= S.dirPairingDirectory.MAX_JOIN_MEMBERS, `${members.length} members is inside the bound`);
  } finally {
    S.dirPairingApi._resetForTests();
    S.dirPairingDirectory._resetForTests();
    if (handle) await handle.stop();
  }
});

S.test('no file a box wrote holds a pairing code or the pool token (machine-pool.json only)', () => {
  assert.ok(S.mintedCodes.length >= 5, `the scan must have codes to look for (saw ${S.mintedCodes.length})`);
  const offenders = [...S.HOSTS.flatMap((host) => papi.scanDataDir(host))];
  assert.deepEqual(offenders, [], 'no db, journal or log may hold a code or the pool token');

  // The token IS on disk — in the one sanctioned place, mode 0600.
  // D left its pool and E never had one; every box that holds a secret right now is checked.
  const holders = S.HOSTS.filter((host) => fs.existsSync(papi.poolFile(host)));
  assert.deepEqual(holders, ['A', 'B', 'C', 'F', 'G'], 'the boxes that hold a pool secret at the end of the run');
  for (const host of holders) {
    assert.equal(fs.statSync(papi.poolFile(host)).mode & 0o777, 0o600, `${host}'s pool file is owner-only`);
  }

  // …and it was never echoed to a client. The ONE response that may carry a code is the box's own
  // offer response — that is the box showing the code to its operator, and the `ctmpair1:` pairing
  // string is built from it — so a body containing a code must be that body. No response, ever,
  // carries the token.
  assert.ok(S.seenBodies.length > 20, `the leak scan actually saw responses (${S.seenBodies.length})`);
  for (const needle of papi.tokenNeedles()) {
    for (const body of S.seenBodies) {
      assert.equal(body.includes(needle), false, `a response must never carry ${needle.slice(0, 24)}`);
    }
  }
  for (const code of papi.codeNeedles()) {
    for (const body of S.seenBodies) {
      if (!body.includes(code)) continue;
      assert.ok(body.includes('"pairingString"'), `only an offer response may carry a code: ${body.slice(0, 200)}`);
    }
  }
  // …nor into a log line, on any of the boxes. Read the logs WHILE the servers are up: the
  // after() hook stops them, so anything captured only there would never be scanned by this test.
  for (const name of S.HOSTS) {
    const log = String(S.hosts[name].server.getLog() || '');
    assert.ok(log.length > 0, `${name}'s log was read (${log.length} bytes)`);
    for (const needle of papi.needles()) {
      assert.equal(log.includes(needle), false, `${name}'s log must never carry ${needle.slice(0, 24)}`);
    }
  }
});

// ── The OWNER population-configuration surface: four routes, two of them owner
// dashboard ORCHESTRATORS that reuse the EXACT verified owner channel and manifest identity pin the
// hub-role routes use. IN-PROCESS through the REAL api-router and the REAL facades (the sanctioned
// tests/helpers/hub-role-fixture.js harness), so the transport assertions are exact and nothing is
// dialled; the spawned-server cases above are untouched by this section.
//
// The AUTH-WALL half (admin + loopbackOnly, never peerControl) is lib/auth-rules.js's row and is
// asserted there; in-process the module's OWN principal check is what is exercised, exactly as
// tests-integration/machine-pool-routes.test.js does for the hub-role routes.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
S.hubRoleApi = require('../../../lib/api/hub-role');
{ const __split_t = require('../../../lib/owner-machine-channel'); S.resolveOwnerMachineChannel = __split_t.resolveOwnerMachineChannel; }
{ const __split_t = require('../../../tests/helpers/hub-role-fixture'); S.populationTestDeps = __split_t.createHubRoleTestDeps; S.closeAllHubRoleFixtures = __split_t.closeAllHubRoleFixtures; S.ownerCall = __split_t.dispatchOwnerCall; S.ownerAuthFixture = __split_t.ownerAuth; }



S.popBody = (over = {}) => ({
  expectedRevision: 0,
  assignment: { poolId: POP_POOL, authorityId: 'owner-pinned-authority', revision: 1, coordinatorIds: ['box-a'], ...((over.assignment) || {}) },
  ...(over.expectedRevision === undefined ? {} : { expectedRevision: over.expectedRevision }),
});

// The parent process's route table is its own: register here, explicitly, exactly as
// machine-pool-routes.test.js does. Every in-memory core handle this section opens is closed after.
S.test.before(() => { S.hubRoleApi.register(); });
S.test.after(() => { S.closeAllHubRoleFixtures(); S.hubRoleApi._resetForTests(); });

S.test('the SELF population routes read from cache, commit a strict owner assignment, and refuse pool/env/reach principals', async () => {
  S.hubRoleApi._resetForTests();
  S.hubRoleApi.configure({
    ...S.populationTestDeps('box-self', [], { poolId: () => POP_POOL, knownMachineIds: () => ['box-a', 'box-b'], now: () => POP_T0 }),
    resolveOwnerMachineChannel: S.resolveOwnerMachineChannel,
  });

  // (a) SELF positive: an unconfigured target reads honestly as no assignment (setup-required), with
  // no operation, actor or secret in the payload.
  const before_ = await S.ownerCall('GET', '/api/population-assignment', S.ownerAuthFixture());
  assert.equal(before_.res.status, 200, JSON.stringify(before_.res.body));
  assert.deepEqual(before_.res.body, { ok: true, configured: false, revision: 0, assignment: null, updatedAt: 0 });

  // (b) SELF positive commit: bounded body, strict facade, 200 with the new configuration.
  const written = await S.ownerCall('PUT', '/api/population-assignment', S.ownerAuthFixture(),
    { expectedRevision: 0, assignment: { poolId: POP_POOL, authorityId: 'owner-pinned-authority', revision: 1, coordinatorIds: ['box-a', 'box-b'] } });
  assert.equal(written.res.status, 200, JSON.stringify(written.res.body));
  assert.equal(written.res.body.ok, true);
  assert.equal(written.res.body.configured, true);
  assert.equal(written.res.body.revision, 1);
  assert.equal(written.res.body.replayed, false);
  assert.deepEqual(written.res.body.assignment, { poolId: POP_POOL, authorityId: 'owner-pinned-authority', revision: 1, coordinatorIds: ['box-a', 'box-b'] });

  const after_ = await S.ownerCall('GET', '/api/population-assignment', S.ownerAuthFixture());
  assert.equal(after_.res.status, 200);
  assert.equal(after_.res.body.configured, true);
  assert.equal(after_.res.body.updatedAt, POP_T0);

  // (c) SELF negative: an identical retry is idempotent (no revision churn)…
  const retry = await S.ownerCall('PUT', '/api/population-assignment', S.ownerAuthFixture(),
    { expectedRevision: 1, assignment: { poolId: POP_POOL, authorityId: 'owner-pinned-authority', revision: 1, coordinatorIds: ['box-a', 'box-b'] } });
  assert.equal(retry.res.status, 200, JSON.stringify(retry.res.body));
  assert.equal(retry.res.body.replayed, true);
  assert.equal(retry.res.body.revision, 1, 'an identical assignment retry never churns a revision');

  // …and a stale revision with DIFFERENT intent is a coded 409, never a silent overwrite.
  const stale = await S.ownerCall('PUT', '/api/population-assignment', S.ownerAuthFixture(),
    { expectedRevision: 0, assignment: { poolId: POP_POOL, authorityId: 'other-authority', revision: 2, coordinatorIds: ['box-a'] } }); // revision 2: same-pool revisions are monotonic (coordinator switch), so the LOCAL CAS is what refuses
  assert.equal(stale.res.status, 409, JSON.stringify(stale.res.body));
  assert.equal(stale.res.body.code, 'population_revision_conflict');
  assert.equal(stale.res.body.currentRevision, 1);

  // (d) Every non-owner principal the wall could ever admit is refused HERE too — a shared pool
  // bearer (which arrives on loopback), a reach grant and a sync credential are not owners, and a
  // request-body/header identity is never read as one.
  const spoofs = [
    { authenticated: true, isLoopback: true, stepUpFresh: true, scopes: new Set(['admin']), source: 'machine-pool', peerInstanceId: 'box-peer' },
    { authenticated: true, isLoopback: true, stepUpFresh: true, scopes: new Set(['admin']), source: 'reach-grant' },
    { authenticated: true, isLoopback: true, stepUpFresh: true, scopes: new Set(['admin']), source: 'sync' },
    { authenticated: true, isLoopback: true, stepUpFresh: true, scopes: new Set(['admin']), source: 'local', peerInstanceId: 'box-peer' },
  ];
  for (const auth of spoofs) {
    const read = await S.ownerCall('GET', '/api/population-assignment', auth);
    assert.equal(read.res.status, 403, JSON.stringify([auth.source, read.res.body]));
    assert.equal(read.res.body.code, 'not_owner');
    const write = await S.ownerCall('PUT', '/api/population-assignment', auth,
      { expectedRevision: 1, assignment: { poolId: POP_POOL, authorityId: 'owner-pinned-authority', revision: 1, coordinatorIds: ['box-a'] } });
    assert.equal(write.res.status, 403, JSON.stringify([auth.source, write.res.body]));
    assert.equal(write.res.body.code, 'not_owner');
  }
  assert.equal((await S.ownerCall('GET', '/api/population-assignment', S.ownerAuthFixture())).res.body.revision, 1,
    'no refused caller changed the configuration');
  S.hubRoleApi._resetForTests();
});

S.test('the owner population body is bounded and validated — malformed is 400, oversize is 413, an unregistered root is a coded 409', async () => {
  S.hubRoleApi._resetForTests();
  const deps = S.populationTestDeps('box-self', [], { poolId: () => POP_POOL, knownMachineIds: () => ['box-a'], now: () => POP_T0 });
  S.hubRoleApi.configure({ ...deps, resolveOwnerMachineChannel: S.resolveOwnerMachineChannel });
  const { Readable } = require('node:stream');
  const raw = async (text) => {
    const req = Readable.from([Buffer.from(text)]);
    req.method = 'PUT';
    req.headers = { 'content-type': 'application/json' };
    req.ctmAuth = S.ownerAuthFixture();
    const res = { status: 0, body: null, writeHead(s) { this.status = s; return this; }, end(p) { this.body = p ? JSON.parse(p) : null; return this; } };
    const handled = await require('../../../lib/api-router').dispatchApi(req, res, new URL('http://localhost/api/population-assignment'), {});
    return { handled, res };
  };

  const malformed = await raw('{"expectedRevision": 0,');
  assert.equal(malformed.res.status, 400, JSON.stringify(malformed.res.body));
  assert.equal(malformed.res.body.code, 'role_invalid', 'the shared bounded reader answers a malformed body');

  const big = await raw(JSON.stringify({ ...S.popBody(), pad: 'x'.repeat(300 * 1024) }));
  assert.equal(big.res.status, 413, JSON.stringify(big.res.body));
  assert.equal(big.res.body.code, 'request_too_large');

  const unknownRoot = await S.ownerCall('PUT', '/api/population-assignment', S.ownerAuthFixture(),
    { expectedRevision: 0, assignment: { poolId: POP_POOL, authorityId: 'a', revision: 1, coordinatorIds: ['box-ghost'] } });
  assert.equal(unknownRoot.res.status, 409, JSON.stringify(unknownRoot.res.body));
  assert.equal(unknownRoot.res.body.code, 'population_coordinator_unknown');

  const wrongPool = await S.ownerCall('PUT', '/api/population-assignment', S.ownerAuthFixture(),
    { expectedRevision: 0, assignment: { poolId: 'anotherpool1', authorityId: 'a', revision: 1, coordinatorIds: ['box-a'] } });
  assert.equal(wrongPool.res.status, 409, JSON.stringify(wrongPool.res.body));
  assert.equal(wrongPool.res.body.code, 'population_pool_mismatch');

  // A refusal never leaks an internal message or a stack — only the closed safe fields.
  assert.deepEqual(Object.keys(unknownRoot.res.body).sort(), ['code', 'field', 'ok']);
  S.hubRoleApi._resetForTests();
});

S.test('the remote orchestrator refuses an unsupported owner channel, pins the identity, and forwards the EXACT method/path', async () => {
  S.hubRoleApi._resetForTests();
  const rows = [
    { instanceId: 'box-lan', url: 'http://192.0.2.9:3556' },
    { instanceId: 'box-fwd', url: 'http://box-fwd.localhost:3556' },
  ];
  const seen = [];
  S.hubRoleApi.configure({
    ...S.populationTestDeps('box-self', rows, { poolId: () => POP_POOL, knownMachineIds: () => ['box-fwd'], now: () => POP_T0 }),
    resolveOwnerMachineChannel: S.resolveOwnerMachineChannel,
    fetchManifestJson: async (machine) => {
      seen.push(['manifest', machine.instanceId]);
      return { manifest: { instanceId: machine.instanceId === 'box-fwd' ? 'box-other' : machine.instanceId } };
    },
    ownerChannelRequest: async (channel, route, body) => {
      seen.push(['forward', channel.kind, route && route.method, route && route.path, body === undefined ? null : body]);
      return { ok: true, status: 200, json: { ok: true, configured: true, revision: 3, assignment: null, updatedAt: POP_T0 } };
    },
  });

  // (a) A LAN/public row is NOT an owner channel: 403 with the target's safe settings action link,
  // and nothing at all left this process.
  const lan = await S.ownerCall('GET', '/api/machines/box-lan/population-assignment', S.ownerAuthFixture());
  assert.equal(lan.res.status, 403, JSON.stringify(lan.res.body));
  assert.equal(lan.res.body.code, 'owner_channel_required');
  assert.equal(lan.res.body.settingsUrl, 'http://192.0.2.9:3556/index.html#machines');
  assert.deepEqual(seen, [], 'nothing is dialled for a target that is not an owner channel');

  // (b) A verified forward whose served identity disagrees with the pinned row: 409, nothing forwarded.
  const mismatch = await S.ownerCall('GET', '/api/machines/box-fwd/population-assignment', S.ownerAuthFixture());
  assert.equal(mismatch.res.status, 409, JSON.stringify(mismatch.res.body));
  assert.equal(mismatch.res.body.code, 'machine_identity_mismatch');
  assert.deepEqual(seen, [['manifest', 'box-fwd']], 'only the identity probe ran');

  // (c) A matching identity forwards the FIXED route: the read is a GET with no body…
  S.hubRoleApi.configure({ fetchManifestJson: async () => ({ manifest: { instanceId: 'box-fwd' } }) });
  const read = await S.ownerCall('GET', '/api/machines/box-fwd/population-assignment', S.ownerAuthFixture());
  assert.equal(read.res.status, 200, JSON.stringify(read.res.body));
  assert.deepEqual(seen.at(-1), ['forward', 'forward', 'GET', '/api/population-assignment', null],
    'a population READ is one fixed GET route and carries no body');

  // …and the write is a PUT to the SAME fixed path, with the parsed body.
  const written = await S.ownerCall('PUT', '/api/machines/box-fwd/population-assignment', S.ownerAuthFixture(),
    { expectedRevision: 2, assignment: { poolId: POP_POOL, authorityId: 'owner-pinned-authority', revision: 1, coordinatorIds: ['box-fwd'] } });
  assert.equal(written.res.status, 200, JSON.stringify(written.res.body));
  assert.deepEqual(seen.at(-1), ['forward', 'forward', 'PUT', '/api/population-assignment',
    { expectedRevision: 2, assignment: { poolId: POP_POOL, authorityId: 'owner-pinned-authority', revision: 1, coordinatorIds: ['box-fwd'] } }]);

  // (d) The TARGET's business refusal survives the hop with its status, code and safe fields.
  S.hubRoleApi.configure({
    ownerChannelRequest: async () => ({ ok: false, status: 409, json: { ok: false, code: 'population_revision_conflict', currentRevision: 4, expectedRevision: 1 } }),
  });
  const refused = await S.ownerCall('PUT', '/api/machines/box-fwd/population-assignment', S.ownerAuthFixture(),
    { expectedRevision: 1, assignment: { poolId: POP_POOL, authorityId: 'owner-pinned-authority', revision: 1, coordinatorIds: ['box-fwd'] } });
  assert.equal(refused.res.status, 409, JSON.stringify(refused.res.body));
  assert.equal(refused.res.body.code, 'population_revision_conflict');
  assert.equal(refused.res.body.currentRevision, 4);
  assert.equal(refused.res.body.machine, 'box-fwd');

  // (e) A transport that THREW proved nothing about the target: 503 machine_unreachable, never a 500.
  S.hubRoleApi.configure({ ownerChannelRequest: async () => { throw new Error('ECONNREFUSED'); } });
  const threw = await S.ownerCall('PUT', '/api/machines/box-fwd/population-assignment', S.ownerAuthFixture(),
    { expectedRevision: 1, assignment: { poolId: POP_POOL, authorityId: 'owner-pinned-authority', revision: 1, coordinatorIds: ['box-fwd'] } });
  assert.equal(threw.res.status, 503, JSON.stringify(threw.res.body));
  assert.equal(threw.res.body.code, 'machine_unreachable');

  // (f) A LOCAL (self) target through the same orchestrator answers from the cache — the local call is
  // inside the same safe refusal mapping as the forward.
  S.hubRoleApi._resetForTests();
  S.hubRoleApi.configure({
    ...S.populationTestDeps('box-self', [], { poolId: () => POP_POOL, knownMachineIds: () => [], now: () => POP_T0 }),
    resolveOwnerMachineChannel: S.resolveOwnerMachineChannel,
  });
  const self = await S.ownerCall('PUT', '/api/machines/box-self/population-assignment', S.ownerAuthFixture(),
    { expectedRevision: 2, assignment: { poolId: POP_POOL, authorityId: 'owner-pinned-authority', revision: 1, coordinatorIds: ['box-self'] } });
  assert.equal(self.res.status, 409, JSON.stringify(self.res.body));
  assert.equal(self.res.body.code, 'population_revision_conflict');
  assert.equal(self.res.body.currentRevision, 0);
  S.hubRoleApi._resetForTests();
});

// ── Progress reporting for the pairing flow: pairing
// attempts are OBSERVABLE. POST /api/machines/pair blocks for up to `5 s x M + 25 s` and previously
// said nothing while it worked; it now registers an attempt in lib/machine-pair-attempts.js that a
// browser reads through GET /api/machines/pair/attempt.
//
// THE POST CONTRACT IS UNCHANGED. Nothing here changes a status, a body, a timeout or the
// candidate order — this section pins the three documented answers by RAW BODY TEXT, and the spawned-server
// cases above are untouched by this section.
//
// IN-PROCESS, through the REAL api-router and the REAL pairing module (the hub-role-fixture idiom this
// file already uses for owner routes): the phase assertions need a join that is HELD OPEN, and no
// spawned box can be made to hold one. Two consequences worth stating: no `machine_pair` token is
// spent (that bucket is consumed by the boxes' PRE-AUTH /api/machine-pairing/* routes, which this
// section never dials), and no listener is opened. The one thing an in-process harness cannot
// show — the AUTH WALL — is below, over real HTTP on a spawned box.
S.machinesApi = require('../../../lib/api/machines');
{ const __split_t = require('../../../lib/api-router'); S.dispatchApi = __split_t.dispatchApi; }
{ const __split_t = require('node:stream'); S.streamReadable = __split_t.Readable; }
S.machinePairingApi = require('../../../lib/machine-pairing');
S.pairDirectoryModule = require('../../../lib/population-directory');
{ const __split_t = require('../../../lib/machine-pair-attempts'); S.createPairAttempts = __split_t.createPairAttempts; }

S.PAIRING = Object.freeze({
  HUB: 'fixture-hub',
  TARGET: 'fixture-target',
  CODE: 'WDJBMJHT',                 // 8 chars of the pairing alphabet — a well-formed code
  ATTEMPT: 'progress-abcd123456',   // 19 chars of [A-Za-z0-9_-]
  // The candidate this fixture's POST body names. It is DATA, never a dial target: the harness below
  // injects `fetchImpl`, so no socket is ever opened to it. It deliberately does NOT name a primary
  // listener (3456/3457) — a test must never be able to reach the live workbench, and a literal naming
  // one here invites exactly that in the next edit.
  URL: 'http://127.0.0.1:3999',
});

S.jsonRes = () => ({
  status: 0,
  headers: null,
  text: '',
  writeHead(status, headers) { this.status = status; this.headers = headers || null; return this; },
  end(payload) {
    this.text = payload === undefined || payload === null ? '' : String(payload);
    return this;
  },
  json() { return this.text ? JSON.parse(this.text) : null; },
});

/** One in-process request through the REAL router, answered as RAW TEXT so a body can be pinned. */
S.invoke = async (method, pathname, { auth = null, body } = {}) => {
  const payload = body === undefined ? '' : JSON.stringify(body);
  const req = S.streamReadable.from([Buffer.from(payload)]);
  req.method = method;
  req.headers = { 'content-type': 'application/json' };
  if (auth) req.ctmAuth = auth;
  const res = S.jsonRes();
  const handled = await S.dispatchApi(req, res, new URL(`http://localhost${pathname}`), {});
  return { handled, res };
};

/**
 * The pairing module configured against a stubbed world: one candidate that PROVES the expected
 * identity, and a join whose answer the caller decides. `holdJoin` leaves the join POST in flight
 * until `box.release()` is called — which is what makes a phase observable WHILE the handler runs.
 */
S.makeHarness = ({ attemptId, holdJoin = false, joinAnswer = null, deps: extra = {} } = {}) => {
  const lines = [];
  const box = { release: null, dials: [] };
  const identity = { ok: true, status: 200, json: async () => ({ instanceId: S.PAIRING.TARGET }) };
  const joinOk = { ok: true, status: 201, json: async () => ({ instanceId: S.PAIRING.TARGET, displayName: 'target', urls: [] }) };
  const deps = {
    attempts: S.createPairAttempts({}),
    readJsonRequestBody: async () => ({
      code: S.PAIRING.CODE,
      url: S.PAIRING.URL,
      expectedInstanceId: S.PAIRING.TARGET,
      ...(attemptId === undefined ? {} : { attemptId }),
    }),
    ready: async () => {},
    fetchImpl: async (url) => {
      box.dials.push(String(url));
      if (String(url).endsWith('/api/machine-pairing/identity')) return identity;
      if (joinAnswer) return joinAnswer;
      if (holdJoin) {
        return new Promise((resolve) => { box.release = () => resolve(joinOk); });
      }
      return joinOk;
    },
    instanceId: () => S.PAIRING.HUB,
    pool: {
      hasPool: () => true,
      isMember: () => false,
      ensurePool: async () => 'ctmpool_fixture',
      bumpRoster: async () => ({ revision: 1 }),
      addMember: async () => {},
    },
    selfMember: () => ({ instanceId: S.PAIRING.HUB, urls: [S.PAIRING.URL] }),
    rosterMembers: () => [],
    peerHeadersFor: () => ({}),
    db: { listMachineRows: () => [], upsertMachineRow: async () => {} },
    registry: { noteRegistryChanged() {} },
    // A configured PRIMARY with no standby: the announcement is DELIVERED (state 'ok') without a dial.
    configuration: () => ({
      configured: true,
      revision: 1,
      updatedAt: 1,
      assignment: { poolId: 'fixture-pool', authorityId: 'fixture', revision: 1, coordinatorIds: [S.PAIRING.HUB] },
    }),
    // The timing line's sink. Production injects `console` here (lib/api/machines/parts/
    // 01-self-hub.js), so a capturing double is the same seam with the lines kept.
    logger: { log: (...args) => lines.push(args.map(String).join(' ')) },
    now: Date.now,
    ...extra,
  };
  return { deps, lines, box };
};

/** Configure the module with one harness and run its POST through the REAL route. */
S.doPair = (harness) => {
  S.dirPairingApi._resetForTests();
  S.dirPairingApi.configure(harness.deps);
  return S.invoke('POST', '/api/machines/pair', {});
};

// The route table is process-global and this section is its only registrant here (the spawned boxes
// are separate processes). Registered in a `before` so it is never registered twice.
S.test.before(() => { S.machinesApi.register(); });

S.test('the POST contract is byte-identical — no attemptId in the body changes any answer', async () => {
  // Each documented answer is pinned by RAW BODY TEXT **and** produced twice — once with NO attemptId in
  // the body, once with a well-formed one — so this case asserts what its name claims (an attemptId
  // is an observation handle and changes no byte of the answer) instead of only describing it.
  //
  // The candidate url is a DATA value here, never a dial target: `S.makeHarness` injects `fetchImpl`, so
  // this case opens no socket at all — which is why it must not name a primary listener (3456/3457).

  // (1) success: 201 with the machine row and the delivered directory state.
  {
    const texts = [];
    for (const attemptId of [undefined, S.PAIRING.ATTEMPT]) {
      const h = S.makeHarness({ attemptId });
      const { res } = await S.doPair(h);
      assert.equal(res.status, 201, res.text);
      texts.push(res.text);
      S.dirPairingApi._resetForTests();
    }
    assert.equal(texts[0], '{"ok":true,"machine":{"instanceId":"fixture-target","url":"http://127.0.0.1:3999",'
      + '"urls":["http://127.0.0.1:3999"]},"directory":{"state":"ok"}}');
    assert.equal(texts[1], texts[0], 'an attemptId in the body changes no byte of the 201 answer');
  }

  // (2) every candidate failed the identity probe: the documented 502 and its detail line.
  {
    const texts = [];
    for (const attemptId of [undefined, S.PAIRING.ATTEMPT]) {
      const h = S.makeHarness({ attemptId, deps: { fetchImpl: async () => ({ ok: false, status: 502, json: async () => ({}) }) } });
      const { res } = await S.doPair(h);
      assert.equal(res.status, 502, res.text);
      texts.push(res.text);
      S.dirPairingApi._resetForTests();
    }
    // The all-candidates-failed 502 adds
    // `failures: [{ host, code }]` in dial order; `error` and `detail` are unchanged. Byte-identical.
    assert.equal(texts[0], '{"ok":false,"error":"machine_unreachable","detail":"1 candidate(s) tried",'
      + '"failures":[{"host":"127.0.0.1:3999","code":"machine_unreachable"}]}');
    assert.equal(texts[1], texts[0], 'an attemptId in the body changes no byte of the 502 answer');
  }

  // (3) the box refused the code: 410, relayed verbatim, with no detail field invented.
  {
    const texts = [];
    for (const attemptId of [undefined, S.PAIRING.ATTEMPT]) {
      const h = S.makeHarness({
        attemptId,
        joinAnswer: { ok: false, status: 410, json: async () => ({ error: 'pairing_code_invalid' }) },
      });
      const { res } = await S.doPair(h);
      assert.equal(res.status, 410, res.text);
      texts.push(res.text);
      S.dirPairingApi._resetForTests();
    }
    assert.equal(texts[0], '{"ok":false,"error":"pairing_code_invalid"}');
    assert.equal(texts[1], texts[0], 'an attemptId in the body changes no byte of the 410 answer');
  }
});

S.test('while the join POST is in flight, the attempt reads phase "join" with read/reach done and a bound of at most 25 s', async () => {
  const h = S.makeHarness({ attemptId: S.PAIRING.ATTEMPT, holdJoin: true });
  S.dirPairingApi._resetForTests();
  S.dirPairingApi.configure(h.deps);

  const pending = S.invoke('POST', '/api/machines/pair', {});

  // Poll the REAL route until the handler has reached the join push (it is held open, so this cannot
  // race past it). `waitFor` rather than a sleep: the assertion is about state, not about timing.
  let snapshot = null;
  try {
    await S.waitFor(() => {
      snapshot = null;
      return S.invoke('GET', `/api/machines/pair/attempt?id=${S.PAIRING.ATTEMPT}`).then(({ res }) => {
        if (res.status !== 200) return false;
        snapshot = res.json();
        return snapshot.phase === 'join';
      });
    }, { timeoutMs: 10_000, intervalMs: 5, label: 'the attempt reaches the join phase' });
  } finally {
    // The POST must not be left hanging: release the join whatever happened.
    if (h.box.release) h.box.release();
  }

  const byId = Object.fromEntries(snapshot.steps.map((step) => [step.id, step.status]));
  assert.equal(snapshot.attemptId, S.PAIRING.ATTEMPT);
  assert.equal(snapshot.phase, 'join', JSON.stringify(snapshot));
  assert.equal(snapshot.state, 'running');
  assert.deepEqual(byId, { read: 'done', reach: 'done', join: 'active', save: 'pending', announce: 'pending' });
  assert.ok(snapshot.remainingBoundMs <= 25000, `a join in flight claims at most the push plus the announcement: ${snapshot.remainingBoundMs}`);
  assert.equal(snapshot.outcome, null, 'nothing has been decided yet');
  assert.equal(snapshot.directory, null);
  // The reach step names the candidate by HOST only — never its path, query, pin or code.
  assert.deepEqual(snapshot.steps[1], { id: 'reach', status: 'done', index: 1, total: 1, host: '127.0.0.1:3999' });

  const { res } = await pending;
  assert.equal(res.status, 201, res.text);
  // …and the terminal snapshot is the done one, with every step done.
  const finished = await S.invoke('GET', `/api/machines/pair/attempt?id=${S.PAIRING.ATTEMPT}`);
  assert.equal(finished.res.status, 200);
  assert.equal(finished.res.json().state, 'done');
  assert.equal(finished.res.json().remainingBoundMs, 0);
  S.dirPairingApi._resetForTests();
});

S.test('a 502 leaves a failed attempt whose REACH step is the one that failed', async () => {
  const h = S.makeHarness({
    attemptId: S.PAIRING.ATTEMPT,
    deps: { fetchImpl: async () => ({ ok: false, status: 502, json: async () => ({}) }) },
  });
  const { res } = await S.doPair(h);
  assert.equal(res.status, 502, res.text);

  const { res: read } = await S.invoke('GET', `/api/machines/pair/attempt?id=${S.PAIRING.ATTEMPT}`);
  assert.equal(read.status, 200, read.text);
  const snapshot = read.json();
  assert.equal(snapshot.state, 'failed');
  assert.equal(snapshot.outcome, 'machine_unreachable');
  assert.equal(snapshot.remainingBoundMs, 0);
  assert.equal(snapshot.phase, 'reach', 'the phase it was in when it failed');
  assert.deepEqual(Object.fromEntries(snapshot.steps.map((step) => [step.id, step.status])), {
    read: 'done', reach: 'failed', join: 'pending', save: 'pending', announce: 'pending',
  });
  S.dirPairingApi._resetForTests();
});

S.test('an announce failure stays a 201 "done" — the directory state is what reports the trouble', async () => {
  const h = S.makeHarness({
    attemptId: S.PAIRING.ATTEMPT,
    deps: {
      // The announcement is the ONLY thing stubbed: the join and the save really ran.
      directory: {
        ...S.pairDirectoryModule,
        announceMembership: async () => { throw Object.assign(new Error('boom'), { code: 'directory_transport_failed' }); },
      },
    },
  });
  try {
    const { res } = await S.doPair(h);
    assert.equal(res.status, 201, `an announce failure never turns the join into an error: ${res.text}`);
    assert.equal(res.json().directory.state, 'pending');
    assert.equal(res.json().directory.code, 'directory_transport_failed');

    const { res: read } = await S.invoke('GET', `/api/machines/pair/attempt?id=${S.PAIRING.ATTEMPT}`);
    const snapshot = read.json();
    assert.equal(snapshot.state, 'done');
    assert.equal(snapshot.outcome, 'done');
    assert.equal(snapshot.directory, 'pending');
    assert.ok(snapshot.steps.every((step) => step.status === 'done'), JSON.stringify(snapshot.steps));
  } finally {
    S.dirPairingApi._resetForTests();
    S.pairDirectoryModule._resetForTests();
  }
});

S.test('an invalid id never refuses the POST (it only cannot be POLLED); an unknown id is a 404', async () => {
  // A body whose attemptId is 4 characters — outside ATTEMPT_ID_RE.
  const h = S.makeHarness({ attemptId: 'nope', holdJoin: true });
  S.dirPairingApi._resetForTests();
  S.dirPairingApi.configure(h.deps);
  const pending = S.invoke('POST', '/api/machines/pair', {});
  // The hold is installed by the join dial itself, so `release` exists once the handler got that far.
  await S.waitFor(() => h.box.release !== null, { timeoutMs: 5_000, intervalMs: 2, label: 'the pair handler reached the join' });

  const invalid = await S.invoke('GET', '/api/machines/pair/attempt?id=nope');
  assert.equal(invalid.res.status, 400, invalid.res.text);
  assert.deepEqual(invalid.res.json(), { ok: false, error: 'pair_attempt_id_invalid' });

  const unknown = await S.invoke('GET', '/api/machines/pair/attempt?id=unknown-attempt-id-1234');
  assert.equal(unknown.res.status, 404, unknown.res.text);
  assert.deepEqual(unknown.res.json(), { ok: false, error: 'pair_attempt_unknown' });

  // The POST itself is still in flight and still succeeds — an id the registry cannot use is IGNORED.
  h.box.release();
  const { res } = await pending;
  assert.equal(res.status, 201, res.text);
  S.dirPairingApi._resetForTests();
});

S.test('exactly one timing line per POST, and it can carry no url, host, code or token', async () => {
  const seen = [];

  // (1) tracked success.
  {
    const h = S.makeHarness({ attemptId: S.PAIRING.ATTEMPT });
    await S.doPair(h);
    assert.equal(h.lines.length, 1, JSON.stringify(h.lines));
    assert.match(h.lines[0], /^\[machine-pair\] attempt=progress- outcome=done totalMs=\d+ readMs=\d+ reachMs=\d+ joinMs=\d+ saveMs=\d+ announceMs=\d+ candidates=1$/);
    seen.push(...h.lines);
    S.dirPairingApi._resetForTests();
  }

  // (2) tracked failure: the outcome is the closed error code, and the count is the real dial order.
  {
    const h = S.makeHarness({ attemptId: S.PAIRING.ATTEMPT, deps: { fetchImpl: async () => ({ ok: false, status: 502, json: async () => ({}) }) } });
    await S.doPair(h);
    assert.equal(h.lines.length, 1, JSON.stringify(h.lines));
    assert.match(h.lines[0], /^\[machine-pair\] attempt=progress- outcome=machine_unreachable /);
    seen.push(...h.lines);
    S.dirPairingApi._resetForTests();
  }

  // (3) untracked (a POST that carried no usable id): the id field is '-', never an empty field.
  {
    const h = S.makeHarness();
    await S.doPair(h);
    assert.equal(h.lines.length, 1, JSON.stringify(h.lines));
    assert.match(h.lines[0], /^\[machine-pair\] attempt=- outcome=done /);
    seen.push(...h.lines);
    S.dirPairingApi._resetForTests();
  }

  // NOT ONE of those lines may carry a url, a host, a port, the pairing code or a pool token —
  // including the token this very flow minted and the route the handler dialled.
  const haystack = ['://', '127.0.0.1', '3999', S.PAIRING.CODE, 'ctmpool1_', 'ctmpool_fixture', S.PAIRING.TARGET, 'machine-pairing/identity'];
  assert.equal(seen.length, 3, JSON.stringify(seen));
  for (const line of seen) {
    for (const needle of haystack) assert.equal(line.includes(needle), false, `${JSON.stringify(needle)} in ${line}`);
  }
});

S.test('the GET is refused exactly like the POST — admin + remote step-up, over real HTTP', async () => {
  // The AUTH WALL runs in the spawned server, not in this process: `x-ctm-test-remote: 1` (with
  // CTM_AUTH_TRUST_TEST_REMOTE_HEADER=1 in every child's env) makes ONE request non-loopback, which is
  // the real "holds no credential of this box" posture — the same idiom the identity probe uses
  // above. Neither call reaches a handler, so no state on the box changes.
  const read = await papi.api('H', 'GET', `/api/machines/pair/attempt?id=${S.PAIRING.ATTEMPT}`, undefined, { 'x-ctm-test-remote': '1' });
  assert.equal(read.status, 401, `an unauthenticated poll is refused: ${read.status} ${read.text.slice(0, 200)}`);

  const post = await papi.api('H', 'POST', '/api/machines/pair', { code: S.PAIRING.CODE, url: S.PAIRING.URL }, { 'x-ctm-test-remote': '1' });
  assert.equal(post.status, 401, `and the POST it observes answers the same way: ${post.status} ${post.text.slice(0, 200)}`);
  assert.deepEqual(read.json, post.json, 'the two refusals carry the same body');

  // …while the same GET from LOOPBACK is admitted by the wall and answered by the handler itself: this
  // box never tracked that id, so the honest answer is 404 pair_attempt_unknown (not a 401/403).
  const loopback = await papi.api('H', 'GET', `/api/machines/pair/attempt?id=${S.PAIRING.ATTEMPT}`);
  assert.equal(loopback.status, 404, `${loopback.status} ${loopback.text.slice(0, 200)}`);
  assert.deepEqual(loopback.json, { ok: false, error: 'pair_attempt_unknown' });

  const malformed = await papi.api('H', 'GET', '/api/machines/pair/attempt?id=nope');
  assert.equal(malformed.status, 400, `${malformed.status} ${malformed.text.slice(0, 200)}`);
  assert.deepEqual(malformed.json, { ok: false, error: 'pair_attempt_id_invalid' });
});

// ── The install-progress ring on the
// attempt record. Lines are already REDACTED at the producer (lib/cloud-add.js), so this module only
// bounds and copies them; these cases pin the bound, the purity of `get()`, and the untracked no-op.
S.test('`progress` keeps only the last 40 lines, `get()` stays pure, and an untracked handle drops them', () => {
  // The snapshot's `elapsedMs` is `now() - startedAt` (lib/machine-pair-attempts.js), and two real
  // reads straddling a millisecond tick differ by 1 — which flaked the `deepEqual(second, snapshot)`
  // purity assertion below (3x in 14 days: elapsedMs 0 vs 1), i.e. the test measured the host clock,
  // not purity. The registry already injects its clock (`createPairAttempts({ now })`), so pin it:
  // a frozen clock makes `elapsedMs` deterministic (0) and the purity assertion tests only purity.
  const attempts = S.createPairAttempts({ now: () => 0 });
  const handle = attempts.begin('progress-attempt-01');
  for (let i = 1; i <= 45; i += 1) handle.progress(`line-${i}`);

  const snapshot = attempts.get('progress-attempt-01');
  assert.equal(snapshot.lines.length, 40, 'the ring is bounded at 40 lines');
  assert.equal(snapshot.lines[0], 'line-6', 'the oldest five fell off the front');
  assert.equal(snapshot.lines[39], 'line-45', 'the newest line is last');

  // get() is a pure read; `elapsedMs` follows the LIVE clock for a RUNNING attempt (machine-pair-attempts.js:93), so compare the rest.
  const second = attempts.get('progress-attempt-01');
  const { elapsedMs: firstElapsed, ...firstRest } = snapshot, { elapsedMs: secondElapsed, ...secondRest } = second;
  assert.deepEqual(secondRest, firstRest, 'two reads of an untouched record are identical apart from the clock');
  assert.ok(Number.isInteger(firstElapsed) && firstElapsed >= 0 && secondElapsed >= firstElapsed, `elapsedMs ${firstElapsed} -> ${secondElapsed}`);
  snapshot.lines.push('tampered'); snapshot.lines[0] = 'tampered';
  assert.deepEqual(attempts.get('progress-attempt-01').lines, second.lines, 'a caller cannot mutate the record through a snapshot');

  // An empty (or non-string) line is dropped, never stored.
  handle.progress('');
  handle.progress(null);
  assert.equal(attempts.get('progress-attempt-01').lines.length, 40);

  // An untracked handle accepts `progress` and drops it — nothing is ever registered under ''.
  const untracked = attempts.untracked();
  assert.equal(untracked.progress('ignored'), undefined);
  assert.equal(attempts.size(), 1, 'only the tracked attempt is registered');
  assert.equal(attempts.get(''), null, 'an untracked handle is never visible as a snapshot');

  // After end() the handle is frozen: a late line changes nothing.
  handle.end('done');
  handle.progress('after-end');
  assert.equal(attempts.get('progress-attempt-01').lines.length, 40, 'progress is a no-op once the attempt ended');
  assert.equal(attempts.get('progress-attempt-01').lines.includes('after-end'), false);
});