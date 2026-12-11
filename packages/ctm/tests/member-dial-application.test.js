'use strict';

// ONE dial for member traffic, and the
// bootstrap exception spelled out.
//
// (pure) a row with a `lanTls` pin + `relayOrigins` yields NO relay origin on the
// application dial list (the peer lane, `applicationDialCandidates`). Every candidate
// is classified by what its URL IS, so a plain row url reads `other`.
// (`db/parts/14-record-sync.js:709-711` stores a relay origin as the row's `url`):
// a roster-shaped PINNED row whose `url` IS a relay origin yields no relay origin.
// A row with NO pin keeps the relay origin (the bootstrap) on the SELF-
// AUTHENTICATING routes only (`bootstrap:true`, its default is false), while the
// bearer-only manifest leg (`_dialUrls(..., {bootstrap:false})`) never dials one.
// The identity probe's list is untouched — `memberDialCandidates`/`dialUrlsOf` still
// carry the full order (relay + alias), so `verifyOriginIdentity` can dial an
// origin directly.
// A census of every module that requires lib/member-dial-candidates.js, classified
// application vs transport vs configuration. A new, unclassified consumer fails here.
//
// Tier: unit. No sockets, no clocks — every row is a literal and the census is a source scan.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const dial = require('../lib/member-dial-candidates');
// The registry split publishes `S._string`/co, which `_dialUrls` reads — required (as tests/machine-
// registry-placeholder-row.test.js does) so the probe's own dial list is the production one.
require('../lib/machine-registry');
const probe = require('../lib/machine-registry/parts/01-probe-agent');
const peer = require('../lib/hub-bridge-peer');

const LAN_URL = 'https://192.0.2.9:3656';
const ROW_URL = 'https://198.51.100.7:3556';
const RELAY_URL = 'https://box-b.r.example.test';
const ALIAS_URL = 'https://mac.r.example.test';
const FINGERPRINT = 'a'.repeat(64);

const pinnedRow = (overrides = {}) => ({
  instanceId: 'ctm-target-b-3456',
  url: ROW_URL,
  urls: [ROW_URL],
  lanTls: { fingerprint: FINGERPRINT, urls: [LAN_URL] },
  peer: { memberKey: 'k', relayOrigins: [RELAY_URL] },
  ...overrides,
});

// =============================================================================================
// — a pinned row never offers a relay origin as the application endpoint
// =============================================================================================

test('a pinned row + relayOrigins yields no relay/alias candidate on the application list', () => {
  const candidates = dial.applicationDialCandidates(pinnedRow(), { aliasOrigin: ALIAS_URL });
  assert.deepEqual(candidates, [
    { kind: 'lan', url: LAN_URL },
    { kind: 'other', url: ROW_URL },
  ], 'only the pinned LAN url and the row url — the relay origin and the alias are tunnel vias');
  assert.equal(candidates.some((c) => c.kind === 'relay' || c.kind === 'alias'), false);
});

test('the peer lane (peerCandidates) drops the relay origin for a pinned row', () => {
  assert.deepEqual(peer.peerCandidates(pinnedRow()), [
    { kind: 'lan', url: LAN_URL },
    { kind: 'other', url: ROW_URL },
  ]);
});

test('a roster-shaped PINNED row whose `url` IS a relay origin never dials it', () => {
  // The shape: db/parts/14-record-sync.js:709-711 heads the stored list with the member's own
  // `peer.relayOrigins`, so `url`/`urls` can BE a relay origin — a field name proves nothing, only
  // what the URL is.
  const row = pinnedRow({ url: RELAY_URL, urls: [RELAY_URL] });
  assert.deepEqual(dial.applicationDialCandidates(row, { aliasOrigin: ALIAS_URL }), [
    { kind: 'lan', url: LAN_URL },
  ], 'the relay origin is classified by what it IS, not by the field it arrived in');
  assert.deepEqual(dial.applicationDialUrlsOf(row, { aliasOrigin: ALIAS_URL }), [LAN_URL],
    'no relay origin on the application dial list, even from `url`');
  assert.deepEqual(peer.peerCandidates(row), [{ kind: 'lan', url: LAN_URL }],
    'and the peer lane drops it too — the pin is what makes this row dialable');
});

test('`loopback` stays LAST — the bootstrap relay/alias never displaces it', () => {
  // The regression this pins: moving the bootstrap candidates to the tail of the list put a DEAD
  // loopback forward ahead of a working relay origin (and re-broke the pool uplink's order).
  const row = pinnedRow({ lanTls: undefined, url: 'http://laptop-a.localhost:3556', urls: ['http://laptop-a.localhost:3556'] });
  assert.deepEqual(dial.applicationDialCandidates(row, { aliasOrigin: ALIAS_URL, bootstrap: true }), [
    { kind: 'relay', url: RELAY_URL },
    { kind: 'alias', url: ALIAS_URL },
    { kind: 'loopback', url: 'http://laptop-a.localhost:3556' },
  ], 'the relay origin and the alias are dialled before the loopback forward');
  assert.deepEqual(dial.applicationDialCandidates(row, { aliasOrigin: ALIAS_URL }), [
    { kind: 'loopback', url: 'http://laptop-a.localhost:3556' },
  ], 'without the bootstrap exception, a pin-less loopback-only row has exactly that one candidate');
});

test('a pin-less row keeps the relay origin on the self-authenticating lanes only', () => {
  const row = pinnedRow({ lanTls: undefined });
  // `bootstrap` defaults to FALSE — the caller that authenticates itself must ask for it.
  assert.deepEqual(dial.applicationDialCandidates(row, { aliasOrigin: ALIAS_URL }), [
    { kind: 'other', url: ROW_URL },
  ], 'the default (bootstrap:false) never dials a relay origin or the alias');
  assert.deepEqual(dial.applicationDialCandidates(row, { aliasOrigin: ALIAS_URL, bootstrap: true }), [
    { kind: 'other', url: ROW_URL },
    { kind: 'relay', url: RELAY_URL },
    { kind: 'alias', url: ALIAS_URL },
  ], 'a bootstrap route keeps them, appended after the direct addresses');
  assert.deepEqual(peer.peerCandidates(row), [
    { kind: 'other', url: ROW_URL },
    { kind: 'relay', url: RELAY_URL },
  ], 'the peer lane is self-authenticating: the bootstrap survives it, the alias is never a peer address');
});

test('the bearer-only manifest leg never dials a relay origin or the alias, pinned or not', () => {
  // `_dialUrls(..., {bootstrap:false})` is exactly what `_probeMachineManifest` (GET /api/sync/manifest)
  // dials. A relay origin there is refused over plugin ingress.
  const pinned = probe._dialUrls(pinnedRow(), { bootstrap: false });
  assert.deepEqual(pinned, [LAN_URL, ROW_URL], 'a pinned row dials its LAN url + row url, never the relay');
  const pinless = probe._dialUrls(pinnedRow({ lanTls: undefined }), { bootstrap: false });
  assert.deepEqual(pinless, [ROW_URL], 'a pin-less row dials its own row url only');
  for (const url of [...pinned, ...pinless]) {
    assert.notEqual(url, RELAY_URL, 'no relay origin on the manifest leg');
    assert.notEqual(url, ALIAS_URL, 'no alias on the manifest leg');
  }
});

test('the default `_dialUrls` keeps the relay/alias bootstrap (the self-authenticating route)', () => {
  const row = pinnedRow({ lanTls: undefined });
  // `_dialUrls` derives the alias anchor itself for the coordinator's own row (deps.ownRelayOrigins
  // names the relay base domain; the row is the coordinator).
  const deps = { coordinatorId: () => row.instanceId, ownRelayOrigins: [RELAY_URL] };
  const urls = probe._dialUrls(row, deps);
  assert.ok(urls.includes(RELAY_URL), 'a pin-less row still bootstraps over its relay origin');
  assert.ok(urls.includes(ALIAS_URL), 'and the alias anchor, on the coordinator row');
  const pinned = probe._dialUrls(pinnedRow(), { ...deps });
  assert.deepEqual(pinned, [LAN_URL, ROW_URL], 'a pinned row never dials either');
});

// =============================================================================================
// — the identity probe is untouched
// =============================================================================================

test('memberDialCandidates/dialUrlsOf still carry the full order for the identity probe', () => {
  const row = pinnedRow();
  assert.deepEqual(dial.memberDialCandidates(row, { aliasOrigin: ALIAS_URL }).map((c) => [c.kind, c.url]), [
    ['lan', LAN_URL], ['row', ROW_URL], ['relay', RELAY_URL], ['alias', ALIAS_URL],
  ], 'the probe dials an origin DIRECTLY to prove it, so its list keeps relay + alias');
  assert.deepEqual(dial.dialUrlsOf(row, { aliasOrigin: ALIAS_URL }), [LAN_URL, ROW_URL, RELAY_URL, ALIAS_URL]);
});

// =============================================================================================
// — the consumer census
// =============================================================================================

// Every module that requires lib/member-dial-candidates.js, classified. A new consumer must be added
// here (with its class) in the same change; an unclassified one fails this test.
const CONSUMERS = {
  // Application traffic: dials the member over its PINNED LAN url (peerFetch races the tunnel).
  'lib/hub-bridge-peer.js': 'application (peer lane; the relay is a bootstrap only)',
  'lib/machine-registry/parts/01-probe-agent.js': 'application (probe sweep; manifest leg is bootstrap:false)',
  'lib/pool-uplink-boot.js': 'application (member-to-coordinator uplink)',
  // Pool-bearer application dials:
  // every one calls `bearerDialCandidates`, the same order minus every relay ingress (it refuses a
  // pool-bearer request at the relay), so they are application-family consumers.
  'lib/api/machine-directory-pairing.js': 'application (pool-bearer dial; bearerDialCandidates)',
  'lib/api/machines/parts/02-handle-machine.js': 'application (pool-bearer dial; bearerDialCandidates)',
  'lib/api/reach.js': 'application (pool-bearer dial; bearerDialCandidates)',
  'lib/hub-bridge-demand.js': 'application (pool-bearer dial; bearerDialCandidates)',
  'lib/population-data-transport.js': 'application (pool-bearer dial; bearerDialCandidates)',
  'lib/population-directory-rows.js': 'application (pool-bearer dial; bearerDialCandidates)',
  'lib/population-history-transport.js': 'application (pool-bearer dial; bearerDialCandidates)',
  'lib/remote-machine-proxy.js': 'application (pool-bearer dial; bearerDialCandidates)',
  // The box replica pass asks `applicationDialCandidates(row, { bootstrap: true, keepRelayWhenPinned: true })`
  // for the SAME coordinator list the pool uplink's plan dials (lib/box-replica-client.js:34 and :74-80), so
  // it is that same application-family dial and not a new class. (Pre-existing gap: the box-replica lane
  // landed the module without this row; classified here so the census test is green again.)
  'lib/box-replica-client.js': 'application (box replica pass; applicationDialCandidates, the pool uplink coordinator list)',
  // (n12): the two link-row helpers (`linkedRow`/`linkDialRow`) moved to their one home in
  // lib/member-dial-candidates.js; both dial/rewrite a link-served row over its own egress.
  'lib/fleet-session-lists.js': 'application (fleet fan-out leg; link-row dial via linkDialRow)',
  'lib/machine-registry-reach.js': 'application (reach hello probe; dials linkDialRow for a linked row)',
  // The mesh dials each
  // peer over its `lan`/`relay` reach links, the same member-traffic ordering, so it is application-family.
  'lib/pool-link-mesh.js': 'application (mesh reach-link dials; lan|relay candidates only)',
  // The link-only mark's non-dialling readers/writers — the manifest
  // publishes `executionHost.reach`, the roster record carries `reach`, the manifest block reader keeps
  // it, and the reach report names the refusal reason. None of them dials: every one reads or writes the
  // ONE mark spelling (`normalizeReachMark`/`linkOnlyRow`).
  'lib/instance-manifest.js': 'configuration (link-only reach mark; manifest executionHost.reach)',
  'lib/machine-manifest-blocks.js': 'configuration (link-only reach mark; manifestHostBlock reader)',
  'lib/machine-access-status.js': 'configuration (link-only refusal reason; the mark reader, never a dial)',
  'lib/api/machine-pool/parts/01-refuse-non.js': 'configuration (link-only reach mark on the roster record; never a dial)',
  // The observed-manifest peer
  // block normalizer carries the row's `reach` mark through the write-back under the same
  // `normalizeReachMark` spelling. State-free and read/write-side only — it never dials.
  'lib/machine-observed-identity.js': 'configuration (link-only reach mark; observed peer-block reader/writer)',
  // Transport: relay origins are tunnel VIAS here, never application endpoints.
  'lib/peer-path.js': 'transport (tunnel via list)',
  // The relay-traffic counter asks `relayHostnamesOf(row)` for the row's relay HOSTNAMES, then
  // hands them to `classifyVia` so the note is labelled `via:'relay'` — a read of the row's origins to
  // LABEL traffic, never a dial (relay origins are tunnel vias here, the same transport family as
  // lib/peer-path.js). The counter lives here rather than in the split part it is built for, so this
  // module — not lib/peer-transport/parts/01-note-socket.js — is the consumer.
  'lib/peer-relay-count.js': 'transport (tunnel via list; relay hosts label a dial note, never dialled)',
  // The box-replica pass asks `classifyDialUrl` for the KIND of each candidate it was handed, keeps only
  // the LAN path (`lan`/`loopback`) and drops a self-origin target: a classification read of the list,
  // never a dial of its own — the dial itself is its `peerFetch` call, the same transport family as
  // lib/peer-relay-count.js above. (Pre-existing gap: the box-replica lane landed this module without the
  // row; classified here so the census is honest and green again.)
  'lib/box-replica-transport.js': 'transport (candidate classifier; keeps the lan | loopback kinds, never dials itself)',
  // Configuration: the alias anchor is derived, never dialled directly.
  'lib/population-directory.js': 'configuration (alias anchor reader)',
  // The pool-member
  // net-guard allowlist is built from the persisted registry; its only member-dial-candidates use is
  // `coordinatorAliasOrigin`, the configuration-derived alias anchor (never dialled here).
  'lib/pool-origin-admission.js': 'configuration (pool-member allowlist; coordinator alias anchor, configuration-derived)',
  // The off-home-LAN signal derives
  // the coordinator's https dial origin (the assignment's coordinator id, then that row's relay/alias
  // candidate) and hands it to `peerPath.lastPath(origin)` — a read of the path table, never a dial.
  'lib/access-methods.js': 'configuration (coordinator dial-origin anchor; read-only, never dials)',
};

/** Every `lib` JavaScript file that requires the module, as repo-relative POSIX paths. */
function consumersOfDialCandidates(root) {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      if (!entry.name.endsWith('.js')) continue;
      const source = fs.readFileSync(abs, 'utf8');
      if (/require\(\s*['"][^'"]*member-dial-candidates['"]\s*\)/.test(source)) {
        files.push(path.relative(root, abs).split(path.sep).join('/'));
      }
    }
  };
  walk(path.join(root, 'lib'));
  return files.sort();
}

test('every lib/** consumer of member-dial-candidates.js is classified', () => {
  const root = path.join(__dirname, '..');
  const found = consumersOfDialCandidates(root);
  const classified = Object.keys(CONSUMERS).sort();
  assert.deepEqual(found, classified,
    'a new consumer must be classified in CONSUMERS (application / transport / configuration) in the same change');
});

test('the module exports the application dial list beside the probe list', () => {
  assert.equal(typeof dial.applicationDialCandidates, 'function');
  assert.equal(typeof dial.applicationDialUrlsOf, 'function');
  assert.equal(typeof dial.memberDialCandidates, 'function');
  assert.equal(typeof dial.dialUrlsOf, 'function');
});
