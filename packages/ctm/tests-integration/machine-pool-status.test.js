'use strict';

// @test-inputs: ../lib/pool-status.js ../lib/machine-pool.js ../lib/api/machine-pool.js ../lib/auth-rules.js ../lib/auth-context.js ../lib/machine-registry.js ../lib/hub-bridge-access.js ../tests/helpers/server-fixture.js ../lib/pool-adopt.js ../lib/api/machine-pairing.js ../bin/ctm-pool.js ../lib/auth-rules/ ../lib/machine-registry/ ../lib/api/machine-pool/
//
// Pool status end to end: the create, adopt-legacy, adopt-invite and reset-local paths
// against TWO REAL SERVERS, through the real HTTP gate, the real auth context, the
// real api-router and the real pairing flow. No fetch is stubbed and no handler is called directly.
//
//   A  the machine the operator is on. It mints the pool and pairs B.
//   B  a second CTM: shows a code, is paired by A.
//
// After pairing, A's own `GET /api/pool/status` must show `hasPool: true` and a member of
// `kind: 'pool'` dialled with `credential: 'pool'` — and, before pairing, `hasPool: false` with no
// members at all. `link.open` is reported here rather than asserted into a corner: this fixture never
// sets trust `'always'` and has no `'pool'` trust yet, so nothing opens a mesh
// link; what is asserted is the invariant the field promises (open ⇒ an openedBy, closed ⇒ null).
//
// A peer hits the SAME route. `Authorization: Bearer <the pool secret>` +
// `X-CTM-Sync-Peer` is how lib/remote-machine-create.js dials a member, and lib/auth-context.js
// resolves that to the machine pool principal (`{sync, peer-control}`) even over loopback — the
// header is what makes it a peer rather than the local browser. The route is NOT a peerControl row
// (the peer allowlist stays closed), so the auth wall refuses the peer with a 403 before the
// handler; the handler's own owner_only refusal is covered by tests/pool-status-contract.test.js.
//
// Zero-leak, the house idiom: EVERY response body this file receives is scanned for the pool token
// prefix and for the token itself. The secret's one sanctioned home is the 0600 machine-pool.json.

const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { hangGuardMsFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const { TOKEN_PREFIX, poolIdOf } = require('../lib/machine-pool');

const HANG_GUARD_MS = hangGuardMsFor(__filename);
const KIND_OPTOUT = {
  CTM_SYNC_SETTINGS_ENABLED: '0',
  CTM_SYNC_SESSIONS_ENABLED: '0',
  CTM_SYNC_POLL_INTERVAL_MS: '600000',
};

let tmpRoot = '';
const hosts = {}; // 'A' | 'B' -> { dir, home, server, id }
const seenBodies = [];

function api(host, method, pathname, body, extraHeaders = null) {
  const target = hosts[host].server;
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const headers = { ...(extraHeaders || {}) };
  if (payload !== null) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = payload.length;
  }
  return new Promise((resolve, reject) => {
    const req = http.request(`${target.url}${pathname}`, { method, agent: false, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        seenBodies.push(text);
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; } // expected: a non-JSON body is asserted on as text
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    req.end(payload === null ? undefined : payload);
  });
}

/** The trusted on-box caller (the browser on A): loopback, no token — an owner principal. */
function asOwner(host, pathname) {
  return api(host, 'GET', pathname);
}

/** A member-to-member call, exactly what buildPeerControlHeaders sends with a pool token. */
function asPeer(host, token, pathname, peerId = 'box-a') {
  return api(host, 'GET', pathname, undefined, { authorization: `Bearer ${token}`, 'x-ctm-sync-peer': peerId });
}

function readInstanceId(host) {
  return api(host, 'GET', '/api/instance/manifest').then((res) => {
    assert.equal(res.status, 200, `GET /api/instance/manifest on ${host}: ${res.status} ${res.text.slice(0, 300)}`);
    const id = String((res.json && (res.json.instanceId || (res.json.manifest && res.json.manifest.instanceId))) || '');
    assert.ok(id, 'the manifest names the box\'s minted instance id');
    return id;
  });
}

function poolToken(host) {
  return JSON.parse(fs.readFileSync(path.join(hosts[host].dir, 'machine-pool.json'), 'utf8')).token;
}

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-pool-status-'));
  for (const name of ['A', 'B']) {
    const dir = path.join(tmpRoot, name);
    const home = path.join(dir, 'home');
    fs.mkdirSync(home, { recursive: true });
    hosts[name] = { dir, home, server: null, id: '' };
  }
  for (const name of ['A', 'B']) {
    hosts[name].server = await startServer({
      dataDir: hosts[name].dir,
      readyTimeoutMs: HANG_GUARD_MS,
      // The fixture binds 127.0.0.1, so the public origin is the only address a paired box can dial.
      // NO env peer token in either box: the pool secret minted by pairing is the only credential.
      env: (port, url) => ({
        CTM_SYNC_PEER_TOKEN: '',
        CTM_SYNC_PEER_TOKENS: '',
        CTM_INSTANCE_ID: '',
        CTM_INSTANCE_TAG: `fp0-${name}`,
        CTM_CANONICAL_PUBLIC_ORIGIN: url,
        HOME: hosts[name].home,
        ...KIND_OPTOUT,
      }),
    });
  }
  for (const name of ['A', 'B']) hosts[name].id = await readInstanceId(name);
  assert.notEqual(hosts.A.id, hosts.B.id, 'two distinct instances');
});

after(async () => {
  for (const host of Object.values(hosts)) {
    if (!host.server) continue;
    try { await host.server.stop(); } catch { /* expected: already stopped */ }
    host.server = null;
  }
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('an unpaired machine reports hasPool false and no members, whatever it can dial', async () => {
  const res = await asOwner('A', '/api/pool/status');
  assert.equal(res.status, 200, `GET /api/pool/status: ${res.status} ${res.text.slice(0, 300)}`);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.hasPool, false, 'no pool file yet (the file decides, not the row count)');
  assert.equal(res.json.poolId, null);
  assert.equal(res.json.roster, null);
  assert.equal(res.json.secret, null, 'no pool ⇒ no secret block');
  assert.deepEqual(res.json.members, []);
  assert.deepEqual(res.json.pending, []);
  assert.deepEqual(res.json.problems, []);
  assert.equal(res.json.self.instanceId, hosts.A.id, 'self is this machine');
});

test('after pairing, the member is kind pool / credential pool, and the secret never leaves the box', async (t) => {
  // The box shows a code, A redeems it — the real flow (no env token anywhere).
  const offer = await api('B', 'POST', '/api/machine-pairing/offers', {});
  assert.equal(offer.status, 201, `offer on B: ${offer.status} ${offer.text.slice(0, 300)}`);
  const paired = await api('A', 'POST', '/api/machines/pair', { code: offer.json.code, url: hosts.B.server.url });
  assert.equal(paired.status, 201, `A pairs B: ${paired.status} ${paired.text.slice(0, 400)}`);
  assert.equal(paired.json.machine.instanceId, hosts.B.id, 'A pinned B by its probed manifest identity');

  const res = await asOwner('A', '/api/pool/status');
  assert.equal(res.status, 200, res.text.slice(0, 300));
  assert.equal(res.json.hasPool, true);
  assert.equal(res.json.poolId, poolIdOf(poolToken('A')), 'the PUBLIC half of the minted token');
  assert.deepEqual(res.json.secret, { generation: 0, previousValidUntil: null, converged: 0, of: 0, waiting: [] },
    'no rotation in flight (owns the rest)');
  assert.deepEqual(res.json.trust, { default: 'ask', perMachine: {} }, 'the fixture never set trust');
  // A minted the secret, so A authored revision 1 of the roster; a member's later push would
  // move `by` to that member. Either is a real id — what matters is that it names a machine.
  assert.equal(res.json.roster.by, hosts.A.id, 'the box that minted the pool authored the roster');
  assert.ok(res.json.roster.revision >= 1);

  assert.equal(res.json.members.length, 1, 'only one OTHER machine: self is its own card');
  const member = res.json.members[0];
  assert.equal(member.instanceId, hosts.B.id);
  assert.equal(member.kind, 'pool', 'pool.isMember decides, and B joined');
  assert.equal(member.credential, 'pool', 'buildPeerControlHeaders sends B the pool secret');
  // `health` is the registry's own word, not a second verdict: it is assigned by the health
  // sweep (lib/machine-registry.js probeMachinesOnce), which the hosted sync worker runs on its poll
  // tick — CTM_SYNC_POLL_INTERVAL_MS is 10 minutes in this fixture, so inside this window a freshly
  // paired row is still at its initial state. OBSERVATION: 'unknown'. Both branches are
  // admitted (a future pairing that probes synchronously would land on 'reachable'), and `route` /
  // `problems` are asserted AGAINST the observed health — that derivation is the contract.
  assert.ok(['unknown', 'reachable'].includes(member.health), `unexpected health ${member.health}`);
  const probed = member.health === 'reachable';
  assert.equal(member.route.kind, probed ? 'direct' : 'none', 'route.kind follows the health the row carries');
  assert.equal(member.route.url, hosts.B.server.url, 'the URL A registered for B, or null — never a second reading');
  assert.equal(member.route.via, null, 'owns forward/relay');
  assert.equal(member.trustHere, 'ask');
  assert.equal(member.rosterRevisionSeen, null, 'fills this');
  assert.deepEqual(member.problems, probed ? ['trust_not_set'] : ['trust_not_set', 'no_route'],
    'a pooled member the owner has not trusted yet; a row no sweep has reached has no route yet');
  // report what link.open is observed as. The invariant is what is asserted here.
  assert.equal(typeof member.link.open, 'boolean');
  assert.equal(member.link.open, false, 'nothing opened a mesh link: no trust always, and trust pool is');
  assert.equal(member.link.openedBy, null, 'a closed link names no opener');
  // The observation itself, printed rather than only asserted into a corner: it records
  // what this fixture actually saw, and the two admitted `health` branches above make that the answer.
  t.diagnostic('[ observation]' + JSON.stringify({
    hasPool: res.json.hasPool,
    roster: res.json.roster,
    member: {
      instanceId: member.instanceId, kind: member.kind, credential: member.credential,
      health: member.health, route: member.route, link: member.link,
      trustHere: member.trustHere, problems: member.problems,
    },
  }));

  // The secret's only home is machine-pool.json — not the status body, and not B's view of A either.
  const body = JSON.stringify(res.json);
  assert.equal(body.includes(TOKEN_PREFIX), false);
  assert.equal(body.includes(poolToken('A')), false);
  assert.equal(body.includes(poolToken('A').split('.')[1]), false, 'not even the secret half');
});

test('a peer principal is refused 403 at the auth wall, and carries no byte of the pool secret', async () => {
  const token = poolToken('A');
  const peer = await asPeer('A', token, '/api/pool/status');
  assert.equal(peer.status, 403, `the machine credential may not read the owner's view: ${peer.text.slice(0, 300)}`);
  // Not a peerControl row (the peer allowlist stays closed): the wall refuses before the handler.
  assert.ok(peer.json && (peer.json.error || peer.json.code), `the refusal is named: ${peer.text.slice(0, 200)}`);
  assert.equal(peer.text.includes(TOKEN_PREFIX), false, 'even the refusal carries nothing');

  // The same machine, as its own owner, still reads it — the refusal is about the PRINCIPAL.
  const owner = await asOwner('A', '/api/pool/status');
  assert.equal(owner.status, 200);

  // …and the peer route it was designed for is untouched: the pool bearer still reads the roster.
  const roster = await asPeer('A', token, '/api/pool/roster');
  assert.equal(roster.status, 200, `GET /api/pool/roster as a peer: ${roster.status} ${roster.text.slice(0, 300)}`);
  assert.equal(roster.json.poolId, poolIdOf(token));
});

test('no response body in this file contains the pool token or its secret half', () => {
  const token = poolToken('A');
  const secretHalf = token.split('.')[1];
  assert.ok(token.startsWith(TOKEN_PREFIX) && secretHalf, 'the fixture really minted a pool token');
  assert.ok(seenBodies.length >= 6, `every call is recorded (${seenBodies.length} bodies)`);
  for (const body of seenBodies) {
    assert.equal(body.includes(TOKEN_PREFIX), false, 'no ctmpool1_ in any response');
    assert.equal(body.includes(secretHalf), false, 'no secret half in any response');
    assert.equal(body.includes(token), false);
  }
});

// ---------------------------------------------------------------------------------------------
// Create / adopt-legacy / adopt-invite / reset-local, folded into this file so the
// integration tier stays inside its file-count ceiling (lint/test-file-count-baseline.json). The
// suite keeps its own servers, hooks and module-level names inside this describe block.
// ---------------------------------------------------------------------------------------------
describe('pool: create, adopt-legacy, adopt-invite, reset-local', () => {
  //
  // Acceptance: the create, adopt-legacy, adopt-invite and reset-local paths against REAL servers.
  //
  // Topology (four booted CTMs, every request through the real HTTP gate, the real auth rules, the real
  // registry and the real db-owner ops):
  //
  //   A  the machine the owner acts on. It holds NO pool at boot; B and C are LEGACY registry rows
  //      (registered by URL, pinned by the manifest probe) dialled with the shared ENV peer token —
  //      today's live hub shape. `ctm-pool adopt --all` / POST /api/pool/adopt-legacy is the act under
  //      test in and the "run it twice" meta.
  //   B  a legacy box A adopts: A asks it for the pool-credential refusal, then resets its local
  //      pool state while A is STOPPED.
  //   C  the second legacy box — at the time of B's adoption it exists only in A's registry, so the
  //      membership reaches it through the roster push, which is the convergence step under test.
  //   D  a box that is ALREADY IN ANOTHER POOL at boot (its machine-pool.json is pre-seeded, exactly
  //      the fixture idiom tests-integration/machine-pool-routes.test.js uses). It needs a target
  //      that is reachable, pinned and pool-owning: it must answer 409 pool_member_exists and be
  //      unchanged afterwards.
  //
  // THE ENV CREDENTIAL IS THE WHOLE ARGUMENT. Every A -> B/C/D dial in this file travels over
  // CTM_SYNC_PEER_TOKEN (the operator's hand-set credential) — never the pool secret A has just
  // minted — which is what `_envPeerHeaders()`'s `{forceEnv: true}` pins. The token is compared by the
  // real lib/auth-context.js, so `principal.source === 'sync-peer-token'` in the handler is exercised
  // for real, not injected.
  //
  // ONE HONEST LIMITATION (shared with tests-integration/machine-pool-pairing.test.js): the fixture
  // binds 127.0.0.1, so machine-to-machine calls are LOOPBACK and would otherwise take the loopback
  // scope shortcut. Every dial this file makes therefore carries the peer headers the real dialer
  // sends (`Authorization` + `X-CTM-Sync-Peer`), and lib/auth-context.js's `_syncCredentialPresented`
  // makes a peer-header request non-loopback for identity purposes — so the peer principal, and the
  // 403 `env_peer_only` refusal, are the real code paths.
  //
  // NO CREDENTIAL-SHAPED LITERAL IN THIS FILE: the env token and the foreign pool token are built at
  // run time (hygiene/privacy rule), and no host is ever `.local`/`.lan`.

  const { test, before, after } = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const http = require('node:http');
  const os = require('node:os');
  const path = require('node:path');
  const { execFileSync } = require('node:child_process');

  const { hangGuardMsFor } = require('../../../tools/wait-for');
  const { startServer } = require('../tests/helpers/server-fixture');
  const { TOKEN_PREFIX } = require('../lib/machine-pool');

  const HANG_GUARD_MS = hangGuardMsFor(__filename);
  // The CLI under test, named by MODULE SPECIFIER rather than a `<…>/bin/…` join: the OSS export
  // relocates the bin directory and rewrites module specifiers, and layout-literal-lint fails a new
  // `path.join(…, 'bin', …)` segment in a test file (shared/repo-root.binScript() answers the ROOT bin,
  // which is not where this project keeps its own entry scripts).
  const CLI = require.resolve('../bin/ctm-pool.js');
  // Runtime-built (never a literal): the env peer credential A/B/C/D all share.
  const ENV_PEER_TOKEN = `fx2-env-${Buffer.from('fp2-adopt-legacy-env-peer-token').toString('base64url')}`;
  // D's own, FOREIGN pool secret — pre-seeded before D boots, so D is "already in another pool".
  const FOREIGN_POOL_TOKEN = `${TOKEN_PREFIX}${Buffer.from('foreign-pool-id-half').toString('base64url').replace(/[^a-z2-7]/g, '').slice(0, 12)}.${Buffer.from('foreign-pool-secret-half').toString('base64url')}`;
  const OTHER_PRIMARY_ID = 'other-primary-0001';
  // The two container kinds that are not this test's business (they only make the child quieter).
  const KIND_OPTOUT = {
    CTM_SYNC_SETTINGS_ENABLED: '0',
    CTM_SYNC_SESSIONS_ENABLED: '0',
    CTM_SYNC_POLL_INTERVAL_MS: '600000',
  };

  let tmpRoot = '';
  //   E the flag-OFF box: it boots with CTM_POOL_EASY=0, so the whole surface must answer
  //      404 pool_easy_disabled there and the CLI must report that refusal rather than a transport fault.
  const HOSTS = ['A', 'B', 'C', 'D', 'E'];
  const hosts = {};

  function api(host, method, pathname, body, extraHeaders = null) {
    const target = hosts[host].server;
    const payload = body === undefined || body === null ? null : Buffer.from(JSON.stringify(body));
    const headers = { ...(extraHeaders || {}) };
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = payload.length;
    }
    return new Promise((resolve, reject) => {
      const req = http.request(`${target.url}${pathname}`, { method, agent: false, headers }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = text ? JSON.parse(text) : null; } catch { json = null; } // expected: a non-JSON error page is asserted on as text
          resolve({ status: res.statusCode, text, json });
        });
      });
      req.on('error', reject);
      req.end(payload === null ? undefined : payload);
    });
  }

  function poolFilePath(name) {
    return path.join(hosts[name].dir, 'machine-pool.json');
  }

  /** The pool file's bytes, or null when this machine has no pool file at all. */
  function poolFileBytes(name) {
    const file = poolFilePath(name);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  }

  function readPoolFile(name) {
    const raw = poolFileBytes(name);
    return raw ? JSON.parse(raw) : null;
  }

  /** The registry rows as the Machines page reads them — the "nothing was written" view.*/
  async function machineRows(name) {
    const res = await api(name, 'GET', '/api/machines');
    assert.equal(res.status, 200, `GET /api/machines on ${name}: ${res.status} ${res.text.slice(0, 300)}`);
    return res.json.machines || [];
  }

  /**
   * The row snapshot both "writes nothing" assertions compare. `health`/`lastSeenAt` are deliberately
   * NOT in it: the registry's own background sweep may legitimately move them while this test runs,
   * and neither is what adopt-legacy or reset-local writes. What IS in it is identity + dial address +
   * enabled — the fields a rogue write would have to change to matter.
   */
  async function rowSnapshot(name) {
    const rows = await machineRows(name);
    return rows
      .map((row) => ({ instanceId: row.instanceId, url: row.url || '', urls: row.urls || [], enabled: row.enabled }))
      .sort((a, b) => String(a.instanceId).localeCompare(String(b.instanceId)));
  }

  async function instanceId(name) {
    const res = await api(name, 'GET', '/api/instance/manifest');
    assert.equal(res.status, 200, `GET /api/instance/manifest on ${name}: ${res.status} ${res.text.slice(0, 300)}`);
    const id = String((res.json && (res.json.instanceId || (res.json.manifest && res.json.manifest.instanceId))) || '');
    assert.ok(id, `${name} has a minted instance id`);
    return id;
  }

  async function poolStatus(name) {
    const res = await api(name, 'GET', '/api/pool/status');
    assert.equal(res.status, 200, `GET /api/pool/status on ${name}: ${res.status} ${res.text.slice(0, 300)}`);
    return res.json;
  }

  /** Register a machine by URL — the legacy env-token row, pinned by the real manifest probe. */
  async function register(name, url) {
    const res = await api(name, 'POST', '/api/machines', { url });
    assert.equal(res.status, 200, `POST /api/machines on ${name}: ${res.status} ${res.text.slice(0, 400)}`);
    return res.json.machine.instanceId;
  }

  /** The env-credential dial a peer would make: the bearer PLUS the peer id header (never loopback). */
  function peerHeaders(token, peerId) {
    return { Authorization: `Bearer ${token}`, 'X-CTM-Sync-Peer': peerId, Accept: 'application/json' };
  }

  test.before(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-pool-adopt-legacy-'));
    for (const name of HOSTS) {
      const dir = path.join(tmpRoot, name);
      const home = path.join(dir, 'home');
      fs.mkdirSync(home, { recursive: true });
      hosts[name] = { dir, home, server: null, id: '' };
    }
    // D boots ALREADY IN ANOTHER POOL: the file is the shape lib/machine-pool.js persists, and
    // the membership set names a primary that has nothing to do with A.
    fs.writeFileSync(poolFilePath('D'), JSON.stringify({
      version: 1,
      token: FOREIGN_POOL_TOKEN,
      previous: null,
      roster: { revision: 4, updatedAt: Date.now(), by: OTHER_PRIMARY_ID },
      members: [OTHER_PRIMARY_ID],
    }, null, 2), { mode: 0o600 });

    for (const name of HOSTS) {
      hosts[name].server = await startServer({
        dataDir: hosts[name].dir,
        readyTimeoutMs: HANG_GUARD_MS,
        // `env` is a function of the leased port/url so each box advertises an address this test can
        // actually dial (the fixture binds 127.0.0.1; the LAN addresses are dead here).
        env: (port, url) => ({
          // E is the one box that must NOT see the new surface.
          CTM_POOL_EASY: name === 'E' ? '0' : '1',
          CTM_INSTANCE_ID: '',
          CTM_INSTANCE_TAG: `fp2-${name}`,
          CTM_CANONICAL_PUBLIC_ORIGIN: url,
          CTM_SYNC_PEER_TOKEN: ENV_PEER_TOKEN,
          CTM_SYNC_PEER_TOKENS: '',
          HOME: hosts[name].home,
          ...KIND_OPTOUT,
        }),
      });
    }
    for (const name of HOSTS) hosts[name].id = await instanceId(name);
    assert.equal(new Set(Object.values(hosts).map((h) => h.id)).size, HOSTS.length, 'four distinct instances');
  });

  test.after(async () => {
    for (const host of Object.values(hosts)) {
      if (!host.server) continue;
      try { await host.server.stop(); } catch { /* expected: already stopped */ }
      host.server = null;
    }
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  test('dry-run writes nothing (A has no pool file and its rows are byte-identical after)', async () => {
    // A starts from the live hub's shape: two legacy rows, no pool anywhere.
    await register('A', hosts.B.server.url);
    await register('A', hosts.C.server.url);
    assert.equal(poolFileBytes('A'), null, 'A holds no pool before the dry run');
    const rowsBefore = await rowSnapshot('A');
    assert.equal(rowsBefore.length, 2, 'A has exactly the two legacy rows');

    const res = await api('A', 'POST', '/api/pool/adopt-legacy', { all: true, dryRun: true });
    assert.equal(res.status, 200, `${res.status} ${res.text.slice(0, 400)}`);
    assert.equal(res.json.dryRun, true);
    assert.equal(res.json.poolId, null, 'a pool-less machine reports no pool id');
    const ids = res.json.candidates.map((entry) => entry.id).sort();
    assert.deepEqual(ids, [hosts.B.id, hosts.C.id].sort(), 'both legacy rows are candidates');
    for (const candidate of res.json.candidates) assert.ok(candidate.url, `${candidate.id} carries a dial URL`);

    assert.equal(poolFileBytes('A'), null, 'the dry run minted no pool file');
    assert.deepEqual(await rowSnapshot('A'), rowsBefore, 'the dry run wrote no registry row');
  });

  test('adopt-legacy pools A, B and C — same poolId, 2 members each, legacy features intact', async () => {
    const res = await api('A', 'POST', '/api/pool/adopt-legacy', { all: true });
    assert.equal(res.status, 200, `${res.status} ${res.text.slice(0, 600)}`);
    assert.equal(res.json.results.length, 2, `both candidates were dialled: ${res.text.slice(0, 600)}`);
    for (const entry of res.json.results) assert.equal(entry.adopted, true, `${entry.id}: ${JSON.stringify(entry)}`);
    assert.deepEqual(res.json.unreachable, [], `the roster push reached every member: ${res.text.slice(0, 600)}`);
    assert.deepEqual(res.json.pushed.sort(), [hosts.B.id, hosts.C.id].sort());

    const tokens = ['A', 'B', 'C'].map((name) => readPoolFile(name));
    for (const name of ['A', 'B', 'C']) assert.ok(tokens[HOSTS.indexOf(name)], `${name} has a pool file`);
    const poolIds = new Set(tokens.map((state) => state.token.split('.')[0]));
    assert.equal(poolIds.size, 1, `all three hold the SAME pool id: ${[...poolIds].join(', ')}`);
    assert.equal(tokens[0].token, tokens[1].token, 'B holds the very secret A minted');
    assert.equal(tokens[1].token, tokens[2].token, 'C holds the very secret A minted');

    // the owner-readable status is the same picture on all three — 2 members each, derived
    // from each box's OWN registry rows (never from a count A pushed).
    for (const name of ['A', 'B', 'C']) {
      const status = await poolStatus(name);
      assert.equal(status.hasPool, true, `${name}.hasPool`);
      assert.equal(status.poolId, tokens[0].token.slice(TOKEN_PREFIX.length).split('.')[0], `${name}.poolId`);
      const ids = status.members.map((member) => member.instanceId).sort();
      const others = HOSTS.filter((other) => other !== name && other !== 'D' && other !== 'E').map((other) => hosts[other].id).sort();
      assert.deepEqual(ids, others, `${name} lists exactly its two peers: ${JSON.stringify(ids)}`);
    }

    // A still dials both with the POOL secret (they are members now), which is what makes the
    // legacy features keep working rather than falling back to a token they no longer expect.
    const rows = await machineRows('A');
    for (const row of rows) assert.equal(row.peerCredential, 'pool', `${row.instanceId} is dialled with the pool secret`);

    // Legacy feature, named: the Machines-page read (GET /api/machines) and the forwarded session-list
    // read (`GET /api/recent-sessions?machine=<B>`, the row the hub renders for a box's sessions).
    const listed = await api('A', 'GET', '/api/machines');
    assert.equal(listed.status, 200);
    assert.deepEqual((listed.json.machines || []).map((row) => row.instanceId).sort(), [hosts.B.id, hosts.C.id].sort());
    // (A 202 is this route's own "the catalog is being rebuilt" answer — the same status a local poll
    // gets — so both are accepted; what matters is that the request was authorised and answered by a
    // recent-sessions handler rather than refused.)
    const sessions = await api('A', 'GET', `/api/recent-sessions?machine=${encodeURIComponent(hosts.B.id)}`);
    assert.ok([200, 202].includes(sessions.status), `forwarded recent-sessions: ${sessions.status} ${sessions.text.slice(0, 300)}`);
    assert.equal(Array.isArray(sessions.json && sessions.json.sessions), true, `a recent-sessions body: ${sessions.text.slice(0, 200)}`);
    assert.doesNotMatch(sessions.text, /insufficient_scope|unauthorized|pool_secret_stale/, 'the peer leg still authorises');
  });

  test('adopt-invite refuses a POOL credential with 403 env_peer_only', async () => {
    const token = readPoolFile('A').token;
    const res = await api('B', 'POST', '/api/pool/adopt-invite',
      { token, version: readPoolFile('A').roster, members: [], primary: { instanceId: hosts.A.id } },
      peerHeaders(token, 'fp2-A'));
    assert.equal(res.status, 403, `${res.status} ${res.text.slice(0, 300)}`);
    assert.equal(res.json.code, 'env_peer_only');
    // …and the same row IS reachable with the env credential (the gate is the SOURCE, not the route):
    // B already has a pool with members, so the env dial is answered by B's 409 rather than 403.
    const envDial = await api('B', 'POST', '/api/pool/adopt-invite',
      { token, version: readPoolFile('A').roster, members: [], primary: { instanceId: hosts.A.id } },
      peerHeaders(ENV_PEER_TOKEN, 'fp2-adopter'));
    assert.equal(envDial.status, 409, `${envDial.status} ${envDial.text.slice(0, 300)}`);
    assert.equal(envDial.json.code, 'pool_member_exists');
  });

  test('meta: a second adopt-legacy (through the CLI) adopts nothing, writes nothing and exits 0', async () => {
    const before = { pool: poolFileBytes('A'), rows: await rowSnapshot('A') };
    const stdout = execFileSync(process.execPath, [CLI, 'adopt', '--all', '--json', '--port', String(hosts.A.server.port)], {
      encoding: 'utf8',
      timeout: 60_000,
    });
    const printed = JSON.parse(stdout);
    assert.deepEqual(printed.results, [], 'nothing left to adopt');
    assert.equal(printed.poolId, readPoolFile('A').token.slice(TOKEN_PREFIX.length).split('.')[0]);
    assert.equal(poolFileBytes('A'), before.pool, 'the second run minted/rotated nothing');
    assert.deepEqual(await rowSnapshot('A'), before.rows, 'the second run wrote no row and deleted none');
  });

  test('a box already in another pool answers pool_member_exists and is unchanged', async () => {
    await register('A', hosts.D.server.url);
    const before = { pool: poolFileBytes('D'), rows: await rowSnapshot('D') };
    assert.deepEqual(before.rows, [], 'D holds no registry row of its own before the attempt');
    assert.deepEqual(readPoolFile('D').members, [OTHER_PRIMARY_ID], 'D is in ANOTHER pool, with a member');

    const res = await api('A', 'POST', '/api/pool/adopt-legacy', { ids: [hosts.D.id] });
    assert.equal(res.status, 200, `${res.status} ${res.text.slice(0, 400)}`);
    assert.deepEqual(res.json.results, [{ id: hosts.D.id, adopted: false, code: 'pool_member_exists' }]);
    assert.equal(res.json.poolId, readPoolFile('A').token.slice(TOKEN_PREFIX.length).split('.')[0], 'A keeps its own pool id');

    assert.equal(poolFileBytes('D'), before.pool, 'D\'s pool file is byte-identical');
    assert.deepEqual(await rowSnapshot('D'), before.rows, 'D wrote no registry row');
    const status = await poolStatus('D');
    assert.deepEqual(status.members.map((m) => m.instanceId), [], 'D still lists no reachable member rows');
    assert.equal(status.poolId, FOREIGN_POOL_TOKEN.slice(TOKEN_PREFIX.length).split('.')[0], 'D is still the other pool');
  });

  test('reset-local on B with A stopped keeps B\'s legacy row and prints the re-join command', async () => {
    // A non-member legacy row on B — the row says no pool verb may ever delete.
    await register('B', hosts.D.server.url);
    const bMembers = readPoolFile('B').members.slice().sort();
    assert.deepEqual(bMembers, [hosts.A.id, hosts.C.id].sort(), 'B knows its two pool members');

    // A goes away FIRST: reset-local must work with nobody reachable.
    await hosts.A.server.stop();
    hosts.A.server = null;

    const res = await api('B', 'POST', '/api/pool/reset-local');
    assert.equal(res.status, 200, `${res.status} ${res.text.slice(0, 400)}`);
    assert.equal(res.json.reset, true);
    assert.match(String(res.json.rejoin || ''), /ctm-pool join/);
    assert.equal(poolFileBytes('B'), null, 'B has no pool file any more');

    // A reset is the ROLLBACK, so it lands on B's pre-pool rows — all three of them. The
    // `machines` table (db.js) keeps no provenance column, so a row created BY the adoption cannot be
    // told from one that existed before it: the fix demotes every member row and deletes none. Before
    // this, the two adopted member rows were lost.
    const rows = await machineRows('B');
    assert.deepEqual(rows.map((row) => row.instanceId).sort(),
      [hosts.A.id, hosts.C.id, hosts.D.id].sort(), 'every row survives a reset');
    assert.equal(res.json.removed, 0, 'reset-local removes no row');
    assert.deepEqual((res.json.kept || []).slice().sort(), [hosts.A.id, hosts.C.id].sort(),
      '`kept` names the former members it put back to legacy');
    const status = await poolStatus('B');
    assert.equal(status.hasPool, false, 'B reports no pool');
    assert.deepEqual(status.members.map((m) => m.instanceId).sort(),
      [hosts.A.id, hosts.C.id, hosts.D.id].sort(), 'B still reads every machine — now as legacy rows');
    assert.deepEqual([...new Set(status.members.map((m) => m.kind))], ['legacy'],
      'the demoted rows are legacy rows, not pool members');
  });

  test('with the flag OFF the four new routes 404 pool_easy_disabled, and the CLI reports it', async () => {
    const cases = [
      ['/api/pool/create', {}],
      ['/api/pool/adopt-legacy', { all: true }],
      ['/api/pool/adopt-invite', { token: 'ctmpair1-not-a-pool-token', version: null, members: [], primary: { instanceId: hosts.A.id } }],
      ['/api/pool/reset-local', {}],
    ];
    for (const [pathname, body] of cases) {
      const res = await api('E', 'POST', pathname, body);
      assert.equal(res.status, 404, `${pathname}: ${res.status} ${res.text.slice(0, 200)}`);
      assert.equal(res.json && res.json.code, 'pool_easy_disabled', `${pathname} code: ${res.text.slice(0, 200)}`);
    }
    assert.equal(poolFileBytes('E'), null, 'the flag-off box minted no pool state');

    // …and the CLI turns that refusal into exit 3 with the stable code, not into "unreachable" (exit 4).
    let cliError = null;
    try {
      execFileSync(process.execPath, [CLI, 'create', '--port', String(hosts.E.server.port)], { encoding: 'utf8', stdio: 'pipe', timeout: 30_000 });
    } catch (error) {
      cliError = error;
    }
    assert.ok(cliError, 'the CLI exits non-zero against a flag-off box');
    assert.equal(cliError.status, 3, `exit ${cliError.status}: ${String(cliError.stderr).slice(0, 300)}`);
    assert.match(String(cliError.stderr), /pool_easy_disabled/);
  });
});
