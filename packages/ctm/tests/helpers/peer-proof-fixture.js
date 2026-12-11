'use strict';

/*
 * Shared "peer proof" fixtures.
 *
 * Fixing the proven-identity reds made several integration fixtures copy the same handful of helpers:
 * the manifest read that yields a host's Ed25519 member key, the roster push that delivers that key to
 * another member, the owner's population write that pins a coordinator, and the in-process relays that
 * present a proven pool principal. They live here as ONE copy, in two clearly separated groups.
 *
 *   Over-HTTP group (a real request travels a host's loopback HTTP gate; the result is
 *   `{status, body, text}` — the shape tests/helpers/remote-pair.js's `api()` returns):
 *     manifestMemberKey(server)                         — the host's advertised `peer.memberKey`
 *     poolTokenOf(dataDir)                              — the host's own pool secret, off its 0600 file
 *     pushRosterWithKeys(target, dataDir, pusher, keys) — deliver keys over `POST /api/pool/roster`
 *     pinCoordinator(server, selfId, coordinatorId, why) — the owner's `PUT /api/population-assignment`
 *     apiWithHeaders(server, method, path, body, headers) — remote-pair's `api()` plus explicit headers
 *     makeWaitForMemberKey({api, waitFor})(host, memberId, label) — bounded wait for a row's key
 *
 *   In-process group (no socket; the caller drives a route handler directly):
 *     poolRelayAuth(hubInstanceId)     — the fake `req.ctmAuth` a real hub dial carries
 *     withCoordinator(hubInstanceId, fn) — a require.cache stub that pins the dialing hub as this
 *                                          machine's coordinator
 *
 * WHY production needs each step is documented on each helper below (the notes moved here from the
 * files that carried one copy apiece).
 *
 * Loading this module also loads lib/peer-identity, whose side effect REGISTERS the coordinator reader
 * (`setOwnerContextProviders`) with the proof leaf. Every production process that decides owner
 * authority requires it (lib/auth-context.js, the peer routes); a file that drives `handleRelay`
 * in-process must too, or `isPoolCoordinator` answers "not a coordinator" for everyone and every
 * honest relay is refused `relay_actor_untrusted`.
 */
require('../../lib/peer-identity');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const { api } = require('./remote-pair');

/* ================================================================================================
 * Over-HTTP group
 * ============================================================================================== */

/** As tests/helpers/remote-pair.js's `api()`, plus explicit headers — the only way to PRESENT a
 * peer bearer to a host from inside the same process (a loopback request carrying
 * `X-CTM-Sync-Peer` is authenticated as that peer, never as the trusted loopback principal). */
function apiWithHeaders(server, method, pathname, body, headers) {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request(`${server.url}${pathname}`, {
      method,
      agent: false,
      headers: { ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}), ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* expected: a non-JSON error body */ }
        resolve({ status: res.statusCode, body: json, text });
      });
    });
    req.on('error', reject);
    req.end(payload || undefined);
  });
}

/** The Ed25519 member key a booted process advertises for itself (`peer.memberKey` in the manifest).
 * lib/peer-sign.js signs every peer dial with it and every receiver proves the signature against
 * exactly this key — there is no other key channel. */
async function manifestMemberKey(server) {
  const res = await api(server, 'GET', '/api/instance/manifest');
  assert.equal(res.status, 200, `GET /api/instance/manifest: ${res.status} ${res.text.slice(0, 300)}`);
  const key = String((res.body && res.body.peer && res.body.peer.memberKey) || '');
  assert.ok(key, `the manifest advertises peer.memberKey: ${res.text.slice(0, 300)}`);
  return key;
}

/** This host's own pool secret, read off the 0600 file lib/machine-pool.js persists — the only place
 * it lives. Every `/api/pool/*` write authenticates with it (`_refuseStaleSecret`). */
function poolTokenOf(dataDir) {
  const file = path.join(dataDir, 'machine-pool.json');
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  const token = String((parsed && parsed.token) || '');
  assert.ok(token, `the pool file names this host's pool secret: ${file}`);
  return token;
}

/**
 * The ROSTER PUSH — the production way a member receives another member's `peer.memberKey`
 * (`lib/remote-machine-create.js` `buildPeerControlHeaders` + `POST /api/pool/roster`; the handler is
 * `lib/api/machine-pool/parts/01-refuse-non.js` `handleRosterPost`, reached only with this host's pool
 * secret).
 *
 * A PAIRING NOW CARRIES THE KEY. `POST /api/machines/pair` puts both hosts in one pool, writes a
 * registry row each way, and that row carries the peer's `peer` block — the JOINER stores the
 * box's own block from the join reply (`lib/api/machine-pairing.js` `handleJoin` ->
 * `lib/api/machine-directory-pairing.js` `handleMachinesPair`) and the box stores the joiner's from the
 * join request (`_selfMember` -> `lib/pool-adopt.js` -> `db.replaceRosterMachines`). A signed pool call
 * between two boxes that just paired is therefore PROVEN with no probe at all, so this push is no longer
 * the only way a row learns a key: it is how a key reaches a row pinned some OTHER way (an add-by-URL or
 * an adopt, which write no `peer` block), and it fills an EMPTY key only
 * (`lib/machine-peer-key-fill.js`) — a row already pinned to a different key is never re-pinned. And
 * `lib/peer-identity.js` `_rosterKeyFor` still resolves a signer only through a row that both IS a pool
 * member and carries `peer.memberKey`, so a row left with no key keeps refusing every peer dial as
 * UNSIGNED (`lib/auth-context.js`: the pool bearer's identity is the PROVEN id, '' when nothing
 * proves it) — `lib/api/hub-bridge.js` `handleRelay` answers 403 `relay_actor_untrusted`, which the hub
 * reports as `machine_unreachable`.
 *
 * Every row the target already holds is pushed back (with `peersById`'s key layered onto the one row
 * that needs it), because the handler's membership write REPLACES this host's membership set and
 * deletes every prior member the body does not list. A row pushed back with no `peer` block is safe:
 * `db/parts/14-record-sync.js` `_peerWriteValue` answers '{}' and the upsert's CASE keeps the stored
 * `peer_json`, so this never unpins a key another push already set (`GET /api/machines` renders no
 * `peer` at all — probed — so `row.peer` is always undefined here).
 */
async function pushRosterWithKeys(target, dataDir, pusherInstanceId, peersById) {
  const listed = await api(target, 'GET', '/api/machines');
  assert.equal(listed.status, 200, `GET /api/machines: ${listed.status} ${listed.text.slice(0, 300)}`);
  const rows = (listed.body && listed.body.machines) || [];
  // The push applies only when it is NEWER than the revision this host holds (`isNewer`; the
  // handler no-ops with `applied:false` otherwise). The pairing already bumped the target's revision,
  // so carry ITS own value forward instead of guessing — the owner read (`/api/pool/status`, which a
  // loopback call may take) is the roster the machine-facing read would answer with anyway.
  const status = await api(target, 'GET', '/api/pool/status');
  assert.equal(status.status, 200, `GET /api/pool/status: ${status.status} ${status.text.slice(0, 300)}`);
  const current = Number((status.body && status.body.roster && status.body.roster.revision) || 0);
  const revision = current + 1;
  const members = rows.map((row) => {
    const urls = Array.isArray(row.urls) && row.urls.length ? row.urls : (row.url ? [row.url] : []);
    const peer = peersById[row.instanceId] || null;
    return {
      instanceId: String(row.instanceId || ''),
      ...(row.displayName ? { displayName: String(row.displayName) } : {}),
      ...(row.url ? { url: String(row.url) } : {}),
      urls: urls.map((url) => String(url)),
      ...(peer ? { peer } : {}),
    };
  }).filter((member) => member.instanceId && member.urls.length);
  assert.ok(members.length, `the target holds roster rows to push back: ${listed.text.slice(0, 300)}`);
  const res = await apiWithHeaders(target, 'POST', '/api/pool/roster', { version: { revision }, members }, {
    Authorization: `Bearer ${poolTokenOf(dataDir)}`,
    // The pusher names ITSELF, exactly as buildPeerControlHeaders does: the header is also what keeps
    // this loopback call from being read as the loopback principal (whose scopes carry no
    // `peer-control`, so `/api/pool/*` would answer 403 `peer_only`).
    'X-CTM-Sync-Peer': pusherInstanceId,
  });
  assert.equal(res.status, 200, `POST /api/pool/roster: ${res.status} ${res.text.slice(0, 400)}`);
  assert.equal(res.body.applied, true, `the roster push applied: ${res.text.slice(0, 400)}`);
  return res.body;
}

/**
 * THE OWNER'S POPULATION WRITE, on the member itself — the exact payload
 * `lib/auto-main-machine.js#ensureAutomaticMainMachine` writes (and forwards to every pool member)
 * when the owner names the main machine: `{poolId, authorityId, revision, coordinatorIds:[hub]}`,
 * through `lib/population-configuration.js#setPopulationConfiguration`.
 *
 * It is what makes `isPoolCoordinator(hub)` true on this member, which is the second half of
 * `lib/api/hub-bridge.js` `handleRelay`'s actor binding: the relayed actor must be the PROVEN
 * caller itself OR a machine the proven caller COORDINATES. The hub brokers box A's call to box B, so
 * on B the proven caller is the hub and the actor is A — B admits it only while the hub is B's pinned
 * coordinator. A pure pairing leaves this unconfigured (`configured:false`, `coordinatorIds:[]`), which
 * is exactly the state the fixture starts from.
 */
async function pinCoordinator(server, selfId, coordinatorId, reason) {
  const status = await api(server, 'GET', '/api/pool/status');
  assert.equal(status.status, 200, `GET /api/pool/status: ${status.status} ${status.text.slice(0, 300)}`);
  const poolId = String((status.body && status.body.poolId) || '');
  assert.ok(poolId, `${reason}: the member names its pool`);
  const read = await api(server, 'GET', '/api/population-assignment');
  assert.equal(read.status, 200, `GET /api/population-assignment: ${read.status} ${read.text.slice(0, 300)}`);
  const revision = Number((read.body && read.body.revision) || 0);
  const written = await api(server, 'PUT', '/api/population-assignment', {
    expectedRevision: revision,
    assignment: { poolId, authorityId: selfId, revision: revision + 1, coordinatorIds: [coordinatorId] },
  });
  assert.equal(written.status, 200, `${reason}: PUT /api/population-assignment: ${written.status} ${written.text.slice(0, 400)}`);
  assert.deepEqual(written.body.assignment.coordinatorIds, [coordinatorId], `${reason}: the coordinator is pinned`);
  return written.body;
}

/**
 * A row's `peer` block is
 * written by three channels — the pairing exchange (both directions), the coordinator's roster push /
 * read-back, and the machine probe. Only the probe reads the member's OWN identity-proved manifest
 * (lib/machine-registry/parts/01-probe-agent.js ~1070-1087, `{ peerSource: 'manifest' }`) and so is the
 * only one allowed to RE-pin a key; the other two fill an empty key only
 * (`lib/machine-peer-key-fill.js`). A primary
 * CANNOT verify a member's signed pool directory announcement until it holds that `peer.memberKey` —
 * lib/peer-identity.js `_rosterKeyFor` fails closed with 403 directory_peer_required otherwise. A
 * pair/unpair is still asynchronous in production where pairing carried no key, but a box that HAS
 * paired already holds the other's key (`handleMachinesPair`), so only a row learned some other way
 * waits for a probe.
 *
 * WHICH PROBE RUNS HERE. The AMBIENT sweep is scoped to the SESSION plane — the population admitted set,
 * live reach/control links and the COORDINATOR roster (lib/hosted-sync-worker/parts/02-resolve-population
 * .js `_resolveSessionScope`). A coordinator-roster row is only probed once this node is an ENABLED
 * coordinator (lib/population-runtime.js `readCoordinatorContext`: the hub ROLE must be `promoting`/
 * `ready`/`degraded`), which a fresh fixture box is not — so the ambient sweep legitimately scopes B out
 * (`sweep.verdict: empty_scope`) however short CTM_SYNC_POLL_INTERVAL_MS is.
 *
 * The PRODUCTION path that refreshes a row with no ambient reason to trust it is the DEMAND probe
 * (lib/fleet-demand-probe.js): the ONE `probeMachinesOnce` the fleet session list runs before it
 * fans out — same write contract (`{ peerSource: 'manifest' }`), no hub.enabled gate, candidates are the
 * enabled non-self rows OUTSIDE the ambient scope. `GET /api/recent-sessions?scope=fleet` is that
 * route in production (lib/fleet-session-list-routes.js -> lib/fleet-session-lists.js#runFleet), so
 * reading it once here is the honest "open the fleet list" a real operator does — never a direct DB
 * write, never a flag that turns enforcement off.
 *
 * Wait for the fact (never sleep) and OBSERVE it through an EXISTING read route: this hub's directory
 * page carries each pool member's stored `peer` block (lib/api/population-directory.js `localPage` ->
 * `projectRow`), which is the same registry row `_rosterKeyFor` reads.
 *
 * The `api` (host string or server object) and `waitFor` are injected because the machine-pool-pairing
 * fixture drives its eight hosts through `parts/01-api.js#api` (which resolves host names and records
 * `seenBodies`) and its own `S.waitFor`. The returned function keeps the fixture's original arguments.
 */
function makeWaitForMemberKey({ api: requestApi, waitFor }) {
  return async function waitForMemberKey(host, memberId, label) {
    // The fleet list is read on every poll only so a probe that had nothing to do on the first read is
    // retried once the row settles; the demand probe is coalesced and rate-limited to one start per
    // 60 s per process (lib/fleet-demand-probe.js), so a repeat is a no-op, never a second dial storm.
    let observed = 'no directory page read yet';
    try {
      await waitFor(async () => {
        await requestApi(host, 'GET', '/api/recent-sessions?scope=fleet&limit=1');
        const res = await requestApi(host, 'GET', '/api/pool/directory?limit=50');
        const json = res.json !== undefined ? res.json : res.body;
        if (res.status !== 200 || !json || !Array.isArray(json.members)) {
          observed = `status ${res.status}: ${res.text.slice(0, 200)}`;
          return false;
        }
        const row = json.members.find((m) => String((m && m.instanceId) || '') === String(memberId));
        observed = JSON.stringify(row || null);
        return !!(row && row.peer && typeof row.peer.memberKey === 'string' && row.peer.memberKey);
      }, { timeoutMs: 30_000, intervalMs: 200, label });
    } catch (error) {
      throw new Error(`${error && error.message ? error.message : error} (last directory row for ${memberId}: ${observed})`);
    }
  };
}

/* ================================================================================================
 * In-process group
 * ============================================================================================== */

/** The `req.ctmAuth` a real hub dial carries on a relay route: a PROVEN pool principal whose
 * `provenInstanceId` is the HUB's own instance id (lib/auth-context.js mints exactly this for a
 * pool bearer whose Ed25519 signature verified; lib/peer-transport.js `peerFetch` -> lib/peer-sign.js
 * `signPeerDialInit` signs with the hub's own key). `lib/api/hub-bridge.js` `handleRelay` reads the
 * caller's identity from here — never from the body's `via.hubInstanceId`. */
function poolRelayAuth(hubInstanceId) {
  return {
    authenticated: true, isLoopback: false, scopes: new Set(['sync', 'peer-control']), stepUpFresh: false,
    source: 'machine-pool', proven: true, provenInstanceId: hubInstanceId, claimedInstanceId: hubInstanceId, keyid: hubInstanceId,
  };
}

/** Run `fn` with the population assignment stubbed so `isPoolCoordinator(hubInstanceId)` is true — the
 * relationship (this machine's pinned pool coordinator === the dialing hub) that admits a hub relaying
 * for a member it coordinates (lib/api/hub-bridge.js handleRelay). lib/peer-identity.js
 * reads it lazily through lib/population-configuration, so a require.cache stub is enough (the same
 * seam tests/hub-bridge-access.test.js, tests/population-interest-relay.test.js and
 * tests/auth-matrix-complete.test.js use). */
async function withCoordinator(hubInstanceId, fn) {
  const p = require.resolve('../../lib/population-configuration');
  const saved = require.cache[p];
  require.cache[p] = { id: p, filename: p, loaded: true, exports: {
    currentPopulationConfiguration: () => ({ configured: true, assignment: { coordinatorIds: hubInstanceId ? [hubInstanceId] : [] } }),
  } };
  try {
    return await fn();
  } finally {
    if (saved) require.cache[p] = saved; else delete require.cache[p];
  }
}

module.exports = {
  apiWithHeaders,
  manifestMemberKey,
  poolTokenOf,
  pushRosterWithKeys,
  pinCoordinator,
  makeWaitForMemberKey,
  poolRelayAuth,
  withCoordinator,
};
