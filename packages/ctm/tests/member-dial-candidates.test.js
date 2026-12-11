'use strict';

// `lib/member-dial-candidates.js` — the ONE dial-list ordering every member row uses.
//
//   - a loopback-only row plus the alias yields [alias, loopback] (loopback LAST, alias first).
//   - the full order lan → row → relay → alias → loopback; dedup by origin; cap 8; relay
//     origins are https origins, at most four; a LAN https url needs the row's fingerprint.
//   - a row whose `url` is a stale LAN address and whose `lanTls` is valid dials in the order
//     `memberDialCandidates` gives — and every migrated site delegates to that ONE order.
//   - no migrated site offers a relay candidate to a POOL-BEARER dial:
//     `bearerDialCandidates(row)` is `memberDialCandidates(row)` minus every relay ingress.
//
// @test-inputs: ../lib/member-dial-candidates.js

const test = require('node:test');
const assert = require('node:assert/strict');

const dial = require('../lib/member-dial-candidates');

const ALIAS = 'https://box-b.relay.example.test';
const FINGERPRINT = 'a'.repeat(64);

test('a row with only a dead loopback forward plus the alias yields [alias, loopback]', () => {
  const row = { instanceId: 'ctm-coord-3456', urls: ['http://box-a.localhost:3556'], peer: {} };
  assert.deepEqual(dial.memberDialCandidates(row, { aliasOrigin: ALIAS }), [
    { kind: 'alias', url: ALIAS },
    { kind: 'loopback', url: 'http://box-a.localhost:3556' },
  ]);
  assert.deepEqual(dial.dialUrlsOf(row, { aliasOrigin: ALIAS }), [ALIAS, 'http://box-a.localhost:3556']);
});

test('the full order is lan -> row -> relay -> alias -> loopback', () => {
  const row = {
    instanceId: 'ctm-coord-3456',
    lanTls: { fingerprint: FINGERPRINT, urls: ['https://box.lan.example.test:3656'] },
    url: 'http://box.pub.example.test:3556',
    urls: ['http://box.pub.example.test:3556', 'http://box.localhost:3556'],
    peer: { memberKey: 'k', relayOrigins: ['https://box.r.example.test'] },
  };
  assert.deepEqual(dial.memberDialCandidates(row, { aliasOrigin: ALIAS }).map((c) => [c.kind, c.url]), [
    ['lan', 'https://box.lan.example.test:3656'],
    ['row', 'http://box.pub.example.test:3556'],
    ['relay', 'https://box.r.example.test'],
    ['alias', ALIAS],
    ['loopback', 'http://box.localhost:3556'],
  ]);
});

test('a LAN url is only a candidate alongside the row’s fingerprint, and only over https', () => {
  const noPin = { lanTls: { urls: ['https://box.lan.example.test:3656'] }, url: 'http://box.example.test:3556' };
  assert.deepEqual(dial.memberDialCandidates(noPin).map((c) => c.kind), ['row'], 'no pin ⇒ no LAN candidate');
  const plainPin = { lanTls: { fingerprint: FINGERPRINT, urls: ['http://box.lan.example.test:3656'] } };
  assert.deepEqual(dial.memberDialCandidates(plainPin), [], 'a plaintext LAN url is not dialled pinned');
});

test('candidates are de-duplicated by origin (protocol+host), first kind wins', () => {
  const row = {
    url: 'https://box.example.test:3556',
    urls: ['https://box.example.test:3556/other', 'http://box.example.test:3556'],
    peer: { relayOrigins: ['https://box.example.test:3556'] },
  };
  assert.deepEqual(dial.memberDialCandidates(row, { aliasOrigin: ALIAS }).map((c) => c.url), [
    'https://box.example.test:3556',
    'http://box.example.test:3556',
    ALIAS,
  ], 'the same origin is dialled once; a different scheme is a different origin');
});

test('the list is capped at 8 and relay origins at four', () => {
  const row = {
    urls: Array.from({ length: 12 }, (_, i) => `http://box-${i}.example.test:3556`),
    peer: { relayOrigins: Array.from({ length: 6 }, (_, i) => `https://box-${i}.r.example.test`) },
  };
  const out = dial.memberDialCandidates(row, { aliasOrigin: ALIAS });
  assert.ok(out.length <= dial.CANDIDATES_MAX, `capped at ${dial.CANDIDATES_MAX}, got ${out.length}`);
  assert.ok(out.filter((c) => c.kind === 'relay').length <= dial.RELAY_ORIGINS_MAX, 'relay origins capped at four');
});

test('a relay origin must be an https ORIGIN — a path or a plaintext url is never dialled', () => {
  const row = {
    peer: { relayOrigins: ['https://box.r.example.test/path', 'http://box.r.example.test', 'https://box.r.example.test'] },
  };
  assert.deepEqual(dial.memberDialCandidates(row), [{ kind: 'relay', url: 'https://box.r.example.test' }]);
});

test('no alias, no alias candidate — and a path-bearing alias is refused', () => {
  const row = { urls: ['http://box.example.test:3556'] };
  assert.deepEqual(dial.memberDialCandidates(row).map((c) => c.kind), ['row']);
  assert.deepEqual(dial.memberDialCandidates(row, { aliasOrigin: 'https://mac.r.example.test/bootstrap' }).map((c) => c.kind), ['row'],
    'an origin is an origin, never a path');
  // The alias is configuration-derived (never a remote row's claim), so a harness http origin is
  // accepted; its USE is still gated by the identity proof at every dial site.
  assert.deepEqual(dial.memberDialCandidates(row, { aliasOrigin: 'http://mac.r.example.test:3556' }).map((c) => c.kind), ['row', 'alias']);
});

test('an empty/missing row is [] — and still dials the alias anchor, never a throw', () => {
  assert.deepEqual(dial.memberDialCandidates(null), []);
  assert.deepEqual(dial.memberDialCandidates({}), []);
  assert.deepEqual(dial.memberDialCandidates(null, { aliasOrigin: ALIAS }), [{ kind: 'alias', url: ALIAS }]);
  assert.deepEqual(dial.memberDialCandidates(undefined, { aliasOrigin: ALIAS }), [{ kind: 'alias', url: ALIAS }]);
});

test('_isLoopbackHostname is the ONE loopback predicate (localhost, 127/8, ::1)', () => {
  for (const host of ['localhost', 'x.localhost', '127.0.0.1', '127.9.9.9', '::1', '0:0:0:0:0:0:0:1', '']) {
    assert.equal(dial._isLoopbackHostname(host), true, `${host || '<empty>'} is loopback`);
  }
  for (const host of ['box.example.test', '192.0.2.10', '10.0.0.1', 'box.lan.example.test']) {
    assert.equal(dial._isLoopbackHostname(host), false, `${host} is not loopback`);
  }
});

// ── The POOL-BEARER list — the same order, relay ingresses removed ────────

test('a stale LAN url plus a valid lanTls dials in memberDialCandidates’ order', () => {
  // The incident shape (an EHOSTDOWN to a stale LAN address): the row's own `url` is a stale
  // direct LAN address while its pinned LAN leaf is current.
  const row = {
    instanceId: 'ctm-L-3456',
    url: 'http://stale.lan.example.test:3466',
    lanTls: { fingerprint: FINGERPRINT, urls: ['https://box.lan.example.test:3656'] },
    peer: { relayOrigins: ['https://box.r.example.test'] },
  };
  assert.deepEqual(dial.memberDialCandidates(row, { aliasOrigin: ALIAS }).map((c) => [c.kind, c.url]), [
    ['lan', 'https://box.lan.example.test:3656'],
    ['row', 'http://stale.lan.example.test:3466'],
    ['relay', 'https://box.r.example.test'],
    ['alias', ALIAS],
  ]);
  // The bearer view is that SAME list — order included — with the two relay ingresses dropped.
  assert.deepEqual(dial.bearerDialCandidates(row, { aliasOrigin: ALIAS }), [
    { kind: 'lan', url: 'https://box.lan.example.test:3656' },
    { kind: 'row', url: 'http://stale.lan.example.test:3466' },
  ]);
});

test('bearerDialCandidates IS memberDialCandidates minus the relay ingress (one definition, one order)', () => {
  // Pinned at the source: if this ever became an independent ordering, "the same order" would
  // stop being true and the two lists could drift apart silently.
  const source = require('node:fs').readFileSync(require.resolve('../lib/member-dial-candidates'), 'utf8');
  assert.equal(
    /return memberDialCandidates\(row, opts\)\.filter\(/.test(source),
    true,
    'bearerDialCandidates must be defined as memberDialCandidates(row, opts).filter(...)',
  );
});

test('a pool-bearer dial is never offered a relay origin or the coordinator alias', () => {
  const row = {
    url: 'http://box.example.test:3556',
    urls: ['http://box.localhost:3556'],
    peer: { relayOrigins: ['https://box.r.example.test'] },
  };
  const bearer = dial.bearerDialCandidates(row, { aliasOrigin: ALIAS });
  assert.deepEqual(bearer.map((c) => c.kind), ['row', 'loopback'], 'the relay origin and the alias are gone; the loopback forward stays');
  for (const candidate of bearer) {
    assert.notEqual(candidate.url, ALIAS);
    assert.equal(/\.r\.example\.test/.test(candidate.url), false);
  }
  // The alias anchor is still dialled when the row names no relay origin of its own — it is the
  // bootstrap address — but ONLY on the signed/member list, never on the bearer one.
  const aliasOnly = { urls: ['http://box.example.test:3556'] };
  assert.deepEqual(dial.bearerDialCandidates(aliasOnly, { aliasOrigin: ALIAS }).map((c) => c.kind), ['row']);
  assert.deepEqual(dial.memberDialCandidates(aliasOnly, { aliasOrigin: ALIAS }).map((c) => c.kind), ['row', 'alias']);
});

test('a row whose OWN url is a relay ingress cannot smuggle one into a bearer dial', () => {
  // A `row`-kind candidate is a relay ingress by ORIGIN, not by kind: the filter tests origins too.
  const row = { url: ALIAS, urls: ['http://box.example.test:3556'], peer: { relayOrigins: [ALIAS] } };
  assert.deepEqual(
    dial.bearerDialCandidates(row, { aliasOrigin: ALIAS }).map((c) => c.url),
    ['http://box.example.test:3556'],
    'the url that IS the alias is dropped even though its kind is `row`',
  );
  // ...and a lanTls leaf that IS a relay origin is dropped the same way.
  const pinned = {
    lanTls: { fingerprint: FINGERPRINT, urls: [ALIAS] },
    urls: ['http://box.example.test:3556'],
    peer: { relayOrigins: [ALIAS] },
  };
  assert.deepEqual(dial.bearerDialCandidates(pinned, { aliasOrigin: ALIAS }).map((c) => c.url), ['http://box.example.test:3556']);
});

// ── a LINK-SERVED row dials the link, never its stale direct-path pins ────────────────
//
// A machine reached over a live reach/pool link gets a view whose `url`/`urls` are the link's loopback
// egress and whose `transport` is 'reach'/'uplink' (lib/machine-registry-reach.js `viewFields`), while
// the ROW still carries whatever `lanTls`/`peer` pins a manifest probe wrote BEFORE the link existed.
// Neither pin can reach the machine the link serves: offered a bearer dial, the stale LAN listener
// answers `403 lan_listener_machines_only` and — since a RESPONSE short-circuits the walk
// (lib/remote-machine-proxy.js `_dialMachineRequest` returns the FIRST response) — the request never
// reaches the link. `linkedRow`/`linkDialRow` are the ONE rule that rewrites such a row for the dial,
// moved here from lib/fleet-session-lists.js so every dial site shares one spelling.

const LINK_EGRESS = 'http://127.0.0.1:41001';
const LINK_FINGERPRINT = 'c'.repeat(64);

/** The linked-row shape: the link egress as `url`/`urls`, plus the stale direct-path pins it still carries. */
function linkedRowFixture(transport) {
  return {
    instanceId: 'ctm-gpu-box-1-3456',
    displayName: 'gpu-box-1',
    url: LINK_EGRESS,
    urls: [LINK_EGRESS],
    transport,
    lanTls: { fingerprint: LINK_FINGERPRINT, urls: ['https://192.0.2.20:3456'] },
    peer: { memberKey: 'k', relayOrigins: ['https://box-fx.r.example.test'] },
  };
}

test('linkedRow is true for reach/uplink and false for direct, an absent transport, or a non-row', () => {
  assert.equal(dial.linkedRow({ transport: 'reach' }), true, 'the grant tunnel is a link');
  assert.equal(dial.linkedRow({ transport: 'uplink' }), true, 'the pool tunnel is a link');
  assert.equal(dial.linkedRow({ transport: ' direct ' }), false, 'only reach/uplink name a link');
  assert.equal(dial.linkedRow({}), false, 'an absent transport is not a link');
  assert.equal(dial.linkedRow(null), false);
  assert.equal(dial.linkedRow(undefined), false);
  assert.equal(dial.linkedRow('reach'), false, 'a bare string is not a row');
});

test('linkDialRow keeps the link egress and drops only the at-rest direct-path pins', () => {
  const row = linkedRowFixture('reach');
  const dialed = dial.linkDialRow(row);
  assert.equal(dialed.url, LINK_EGRESS, 'the link egress url is kept');
  assert.deepEqual(dialed.urls, [LINK_EGRESS], 'and its urls');
  assert.equal(dialed.lanTls, null, 'the pinned LAN listener is dropped');
  assert.equal(dialed.peer, null, 'the pinned peer block is dropped');
  assert.equal(row.lanTls.fingerprint, LINK_FINGERPRINT, 'the caller’s row is never mutated');
  assert.deepEqual(row.peer.relayOrigins, ['https://box-fx.r.example.test']);
});

test('a link-served row’s bearer dial list is only its own url — the link egress', () => {
  for (const transport of ['reach', 'uplink']) {
    assert.deepEqual(
      dial.bearerDialCandidates(linkedRowFixture(transport), { aliasOrigin: ALIAS }).map((c) => c.url),
      [LINK_EGRESS],
      `${transport}: the stale LAN pin and the relay origin are never dialled`,
    );
  }
});

test('a direct row keeps today’s order — the pinned LAN url first, the fix touches only a link row', () => {
  assert.deepEqual(
    dial.bearerDialCandidates(linkedRowFixture('direct'), { aliasOrigin: ALIAS }).map((c) => c.url),
    ['https://192.0.2.20:3456', LINK_EGRESS],
    'an unlinked row still dials its pinned LAN url first and its loopback forward last',
  );
});

test('every migrated dial site delegates to bearerDialCandidates (the ONE order)', () => {
  // The copies now ask for the ONE order instead of composing their own.
  // A site that reverts to its own `row.url`/`urls` walk — or that switches to the member (relay-capable)
  // list — makes this table red, which is what keeps true at every pool-bearer dial.
  const MIGRATED = [
    ['lib/remote-machine-proxy.js', 'machineDialCandidates'],
    ['lib/api/machines/parts/02-handle-machine.js', '_dialUrlsFor'],
    ['lib/population-directory-rows.js', '_dialUrlsFor'],
    ['lib/api/reach.js', '_peerDialUrls'],
    ['lib/hub-bridge-demand.js', '_rowBase'],
    ['lib/api/machine-directory-pairing.js', '_rowDialUrls'],
    ['lib/population-data-transport.js', 'rowUrls'],
    ['lib/population-history-transport.js', 'rowUrls'],
  ];
  const failures = [];
  for (const [file, fn] of MIGRATED) {
    let source = '';
    try {
      source = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', file), 'utf8');
    } catch (error) {
      failures.push(`${file}: unreadable (${error.code || error.message})`);
      continue;
    }
    if (!source.includes('bearerDialCandidates(')) {
      failures.push(`${file}: ${fn} must call bearerDialCandidates(...) — a pool-bearer dial is never offered a relay ingress`);
      continue;
    }
    if (!new RegExp(`function\\s+${fn}\\s*\\(`).test(source)) {
      failures.push(`${file}: ${fn}() is gone — update this table with the site's new name`);
    }
  }
  // Rides the row module (population-directory.js imports `_dialUrlsFor` from it) — asserted so a
  // future inlining there cannot quietly re-introduce a second ordering.
  const directory = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'lib/population-directory.js'), 'utf8');
  if (!directory.includes("./population-directory-rows")) {
    failures.push('lib/population-directory.js: the directory page must keep reading its dial urls from lib/population-directory-rows.js');
  }
  assert.deepEqual(failures, []);
});

// ── The alias anchor's own derivation ────────────────────────────────────────────────
//
// This file is inside create-memda's payload, whose loader contract refuses a relative `require` of the
// relay plugin ("does not resolve to a contained payload file"), so the base domain is DERIVED from a
// relay origin this box already knows — the caller's own advertised origins first (`opts.ownRelayOrigins`,
// read by the caller from lib/peer-identity.js), then a caller-passed row origin (`opts.relayOrigins`) —
// by dropping the hostname's first label. No known origin ⇒ no alias at all.
//
// The origins are passed IN (this module is a LEAF — see the leaf-guard test below): it never requires
// lib/peer-identity.js itself, which closed a 43-node lib/** dependency cycle.

/** Run `fn` with NO follow reconciler wired, i.e. the documented default slug. */
function withNoFollow(fn) {
  const follow = require('../lib/phone-origin-follow');
  follow.setActiveFollow(null);
  try {
    return fn();
  } finally {
    follow.setActiveFollow(null);
  }
}

test('the alias base domain is the caller’s own relay origin, hostname minus its first label', () => {
  const origin = withNoFollow(() => dial.coordinatorAliasOrigin({ ownRelayOrigins: ['https://own.r.example.test'] }));
  assert.equal(origin, 'https://mac.r.example.test', 'the first label is the slug slot; the rest is the base domain');
  // An own origin WINS over a row's claim; the row origin is only the fallback.
  const preferred = withNoFollow(() => dial.coordinatorAliasOrigin({
    ownRelayOrigins: ['https://own.r.example.test'],
    relayOrigins: ['https://row.r.other.test'],
  }));
  assert.equal(preferred, 'https://mac.r.example.test', 'the caller’s own origin is read first');
});

test('with no own origin a row origin is the fallback — and with neither there is no alias', () => {
  const fromRow = withNoFollow(() => dial.coordinatorAliasOrigin({ relayOrigins: ['https://coord.r.example.test'] }));
  assert.equal(fromRow, 'https://mac.r.example.test', 'the caller-passed row origin is the fallback');

  assert.equal(withNoFollow(() => dial.coordinatorAliasOrigin()), '', 'no known relay origin ⇒ no alias anchor at all');
  assert.equal(withNoFollow(() => dial.coordinatorAliasOrigin({ relayOrigins: [] })), '',
    'an empty row list is the same as none');
  assert.equal(withNoFollow(() => dial.coordinatorAliasOrigin({ ownRelayOrigins: [] })), '',
    'an empty own list is the same as none');
  assert.equal(withNoFollow(() => dial.coordinatorAliasOrigin({ relayOrigins: ['https://memda.test'] })), '',
    'a two-label host has no label to drop, so it names no base domain');
  assert.equal(withNoFollow(() => dial.coordinatorAliasOrigin({ relayOrigins: ['http://a.r.example.test'] })), '',
    'a plaintext origin is not a relay origin');
});

test('the slug is the follow reconciler’s own reader, and its flag still gates the alias', () => {
  const follow = require('../lib/phone-origin-follow');
  const saved = process.env[follow.FLAG];
  try {
    follow.setActiveFollow({ status: () => ({ state: 'held', slug: 'box9' }) });
    assert.equal(
      dial.coordinatorAliasOrigin({ ownRelayOrigins: ['https://box9.r.example.test'] }),
      'https://box9.r.example.test',
      'the configured follow slug is reused, never a second constant',
    );
    process.env[follow.FLAG] = '0';
    assert.equal(
      dial.coordinatorAliasOrigin({ ownRelayOrigins: ['https://box9.r.example.test'] }),
      '',
      'the relay follow flag off ⇒ no alias anchor',
    );
  } finally {
    follow.setActiveFollow(null);
    if (saved === undefined) delete process.env[follow.FLAG];
    else process.env[follow.FLAG] = saved;
  }
});

// ── `classifyDialUrl` — what a dial URL IS ───────────────────────────────────────────────────────
//
// `db/parts/14-record-sync.js:709-711` heads a
// member row's stored `url`/`urls` with its OWN advertised relay origins, so a candidate's kind cannot
// be inferred from the field it came from. classifyDialUrl is the ONE classifier.

const EX_ALIAS = 'https://mac.r.example.test';
const EX_FINGERPRINT = 'b'.repeat(64);

/** The roster shape: `url` IS one of the row's own `peer.relayOrigins`, and the row is pinned. */
function h3Row(overrides = {}) {
  return {
    instanceId: 'ctm-box-b-3456',
    url: 'https://box-b.r.example.test',
    urls: ['https://box-b.r.example.test', 'https://192.0.2.11:3556'],
    lanTls: { fingerprint: EX_FINGERPRINT, urls: ['https://192.0.2.12:3656'] },
    peer: { memberKey: 'k', relayOrigins: ['https://box-b.r.example.test'] },
    ...overrides,
  };
}

test('a row `url` that IS one of its own relayOrigins classifies `relay`, not `row`', () => {
  const row = h3Row();
  assert.equal(dial.classifyDialUrl(row.url, row), 'relay', 'the field proves nothing, the URL does');
  assert.equal(dial.classifyDialUrl(row.lanTls.urls[0], row), 'lan', 'a lanTls origin WITH the pin is the LAN');
  assert.equal(dial.classifyDialUrl(row.urls[1], row), 'other', 'a raw address with no pin is neither');
});

test('any host under the relay base domain classifies `relay`', () => {
  const row = h3Row();
  assert.equal(dial.classifyDialUrl('https://other.r.example.test', row), 'relay',
    'hostname ends with "." + the relay base domain of peer.relayOrigins');
  assert.equal(dial.classifyDialUrl('https://example.test', row), 'other', 'a bare base-domain host is not under it');
  assert.equal(dial.classifyDialUrl('https://other.r.example.test', { peer: { relayOrigins: [] } }), 'other',
    'no known relay origin ⇒ no base domain ⇒ no relay classification');
});

test('`lan` needs BOTH the lanTls origin and the fingerprint; loopback and alias are their own kinds', () => {
  assert.equal(dial.classifyDialUrl('https://192.0.2.12:3656', h3Row({ lanTls: { urls: ['https://192.0.2.12:3656'] } })), 'other',
    'the same origin with NO fingerprint is not a pinned LAN url');
  const loopbackRow = { url: 'http://127.0.0.1:3556', urls: ['http://laptop-a.localhost:3556'], peer: {} };
  assert.equal(dial.classifyDialUrl(loopbackRow.url, loopbackRow), 'loopback');
  assert.equal(dial.classifyDialUrl(loopbackRow.urls[0], loopbackRow), 'loopback');
  const aliasRow = { url: 'https://box-b.r.example.test', peer: { relayOrigins: ['https://box-b.r.example.test'] } };
  assert.equal(dial.classifyDialUrl(EX_ALIAS, aliasRow, { aliasOrigin: EX_ALIAS }), 'alias',
    'the alias is checked FIRST — it is normally a host under the relay base domain');
  assert.equal(dial.classifyDialUrl(EX_ALIAS, aliasRow), 'relay', 'without the caller naming it, it is just another relay host');
});

test('a non-http(s) or unparsable value is null, never a kind', () => {
  for (const value of ['ftp://box.example.test', 'ws://box.example.test', 'not a url', '', null, undefined]) {
    assert.equal(dial.classifyDialUrl(value, h3Row()), null, `${String(value)} is not a dial target`);
  }
});

test('LEAF (dependency-lint): the module requires nothing but pure helpers and phone-origin-follow', () => {
  // The regression this pins: requiring lib/peer-identity.js here closed a 43-node lib/** cycle
  // (peer-identity → member-dial-candidates → 01-probe-agent → machine-registry → db.js → …).
  const source = require('node:fs').readFileSync(require.resolve('../lib/member-dial-candidates'), 'utf8');
  const specifiers = [...source.matchAll(/require\(\s*'([^']+)'\s*\)/g)].map((m) => m[1]);
  for (const spec of specifiers) {
    assert.ok(
      spec === './phone-origin-follow' || spec === './env-flags',
      `member-dial-candidates.js must stay a leaf; found require('${spec}')`,
    );
  }
});
