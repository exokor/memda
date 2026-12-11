'use strict';

// The ONE dial list for every pool member row.
//
// This is the owner's generic rule: every machine dials every pool member the SAME way, coordinator or
// not, on or off the LAN. So the ordering lives here ONCE and its callers delegate:
//
//   * `lib/machine-registry/parts/01-probe-agent.js` `_dialUrls(machine)` — the probe sweep and the
//     hub control link (/ws): `dialUrlsOf(machine)`.
//   * `lib/hub-bridge-peer.js` `peerCandidates(row)` — the member-to-member peer lane, which keeps its
//     `peer.memberKey` precondition and its kinds `lan`|`row`|`relay` (it never dials a loopback
//     forward, as before).
//   * `lib/pool-uplink-boot.js` `_poolPlan()` — the member-to-coordinator uplink, which is the ONE
//     caller that passes `aliasOrigin` (the coordinator's relay alias).
//
// APPLICATION traffic (the signed
// peer lane, the probe-sweep manifest leg, the pool uplink) dials `applicationDialCandidates` /
// `applicationDialUrlsOf` instead — the same order minus the relay/alias candidates, which are the
// BOOTSTRAP exception and stay only for a row with no `lanTls.fingerprint` (and only on a route that
// authenticates itself). `memberDialCandidates`/`dialUrlsOf` keep the full order for the identity
// probe (`lib/peer-identity.js`, which must dial an origin DIRECTLY to prove it) and the tunnel via
// list (`lib/peer-path.js`).
//
// Order, de-duplicated by origin, capped at 8:
//   (a) the row's pinned LAN https urls (only alongside `lanTls.fingerprint`);
//   (b) the row's own non-loopback `url`/`urls`;
//   (c) the member's advertised relay origins (`peer.relayOrigins`, https origins only, at most 4);
//   (d) the coordinator alias origin (passed by the caller; https origin only);
//   (e) loopback-forward row urls LAST — a copied hub ssh forward (`http://x.localhost:3556`) is never
//       first and, on a row that has any real address, is never dialled at all.
//
// Pure: no state, no clock, no I/O. `coordinatorAliasOrigin()` is the one impure reader (it reads the
// follow slug the box already holds and a relay origin the box already knows); it is deliberately
// separate from the ordering function so the dial list stays testable without a relay.

// The dial list is bounded like every other peer advertisement in this family.
const CANDIDATES_MAX = 8;
// The relay-origin cap (`RELAY_ORIGINS_MAX` in lib/peer-identity.js) — a hostile row cannot widen it.
const RELAY_ORIGINS_MAX = 4;
// The reach mark an
// outbound-only member advertises about itself. A link-only row has NO inbound address — peers reach it
// only over links IT opened — so nothing here may dial its (stale) pins. Exported so the
// advertisement writers (`lib/peer-identity.js`, `lib/instance-manifest.js`) share ONE spelling without
// this LEAF requiring them (see the header: peer-identity → member-dial-candidates → 01-probe-agent was
// a 43-node cycle, so the dependency runs the other way).
const LINK_ONLY_REACH = 'link-only';

/** Trim to a string, capped; non-strings stringify, null/undefined read ''. */
function _text(value, max = 400) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function _block(value) {
  return value && typeof value === 'object' ? value : null;
}

/**
 * Is this row a LINK-ONLY
 * member — an outbound-only box that advertises no inbound address and is reachable only over the links
 * it opens? Read from every shape the mark can arrive in, because the same fact travels three channels
 * that outlive one another: the stored row's own `reach`, the manifest's `executionHost.reach`, and the
 * peer advertisement's `reach` (the block that rides `peer_json` through a roster push). Never throws.
 *
 * @param {object|null} row
 * @returns {boolean}
 */
function linkOnlyRow(row) {
  const target = _block(row);
  if (!target) return false;
  const host = _block(target.executionHost);
  const peer = _block(target.peer);
  return _text(target.reach, 40) === LINK_ONLY_REACH
    || (host ? _text(host.reach, 40) === LINK_ONLY_REACH : false)
    || (peer ? _text(peer.reach, 40) === LINK_ONLY_REACH : false);
}

/**
 * The mark as a STORE or a wire gate may KEEP it — the ONE value, or
 * null. Anything else (a typo, a token a later build adds, a junk string) is dropped rather than
 * echoed onward, so a row can never claim a reach class this build does not implement, and a row
 * written without a mark reads back byte-for-byte its old shape. The ONE spelling of "only
 * 'link-only' is kept", shared by the manifest block reader and the directory projection so a
 * stored mark and a dialled mark cannot drift apart.
 *
 * @param {*} value
 * @returns {string|null}
 */
function normalizeReachMark(value) {
  return _text(value, 40) === LINK_ONLY_REACH ? LINK_ONLY_REACH : null;
}

/**
 * A loopback host is never a peer address. A copied hub ssh forward (`http://box-c.localhost:3566`,
 * `http://127.0.0.1:3556`) is exactly the row this family must never dial first: it is the HUB's
 * forward into the box, not the box's own address, and nothing on this machine listens on it (census, measured rc=7). MOVED here from lib/hub-bridge-peer.js (:160) as the ONE spelling — that
 * module imports it back rather than keeping a second copy.
 */
function _isLoopbackHostname(hostname) {
  const host = _text(hostname, 200).toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
  if (/^127\./.test(host)) return true;
  return false;
}

/** Parse one http/https url into `{url, hostname, origin}`, or null when it is not a dial target. */
function _parseHttpUrl(value) {
  const raw = _text(value, 1000).replace(/\/+$/, '');
  if (!raw) return null;
  let parsed = null;
  try {
    parsed = new URL(raw);
  } catch {
    return null; // expected: a malformed row url is not a dial target
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  return { url: raw, hostname: parsed.hostname, origin: `${parsed.protocol}//${parsed.host}`.toLowerCase() };
}

/**
 * The ordered dial list for one member row.
 *
 * @param {object|null} row       a machine row (db shape or roster member shape)
 * @param {{aliasOrigin?:string}} [opts] `aliasOrigin` (e.g. `https://box-b.r.memda.sh`) is passed only
 *        for the coordinator's row; '' disables the alias candidate
 * @returns {Array<{kind:'lan'|'row'|'relay'|'alias'|'loopback', url:string}>} max 8, origin-deduped
 */
function memberDialCandidates(row, { aliasOrigin = '' } = {}) {
  // A missing row is still dialled for the alias: the anchor is the coordinator's name, not the row's,
  // so a member whose coordinator row was never written can still bootstrap.
  const target = _block(row) || {};
  // A LINK-ONLY member with no live link names NO dial address — its pins are stale by construction
  // (it listens on nothing), so nothing here may be dialled. A LINKED link-only row is already rewritten
  // by the overlay (`lib/machine-registry-reach.js` `viewFields`: the link's egress as `url`/`urls`,
  // `transport` 'reach'/'uplink'), and `linkedRow` is true for it, so today's link egress flows through
  // unchanged. This guard runs FIRST so no `row`/`lan`/`relay`/`loopback`/`alias` candidate can escape.
  if (linkOnlyRow(target) && !linkedRow(target)) return [];
  const peer = _block(target.peer) || {};

  const out = [];
  const seenOrigins = new Set();
  const push = (kind, value, { originOnly = false, httpsOnly = false } = {}) => {
    if (out.length >= CANDIDATES_MAX) return;
    const parsed = _parseHttpUrl(value);
    if (!parsed) return;
    if (httpsOnly && !/^https:\/\//i.test(parsed.url)) return;
    if (originOnly && parsed.url !== parsed.origin) return; // an origin is an origin, never a path
    if (seenOrigins.has(parsed.origin)) return;
    seenOrigins.add(parsed.origin);
    out.push({ kind, url: parsed.url });
  };

  // (a) the pinned LAN https urls — advertised only alongside a fingerprint, so a row with no pin has
  // no LAN candidate (peerFetch would refuse it `machine_tls_pin_missing` anyway).
  const lanTls = _block(target.lanTls);
  if (lanTls && _text(lanTls.fingerprint, 128)) {
    for (const url of Array.isArray(lanTls.urls) ? lanTls.urls : []) {
      push('lan', url, { httpsOnly: true });
    }
  }
  // (b) the row's OWN url and dial list, minus every loopback forward.
  const rowUrls = [target.url, ...(Array.isArray(target.urls) ? target.urls : [])];
  for (const url of rowUrls) {
    const parsed = _parseHttpUrl(url);
    if (!parsed || _isLoopbackHostname(parsed.hostname)) continue;
    push('row', parsed.url);
  }
  // (c) the member's relay origins (https origins, at most four — lib/peer-identity.js).
  for (const origin of (Array.isArray(peer.relayOrigins) ? peer.relayOrigins : []).slice(0, RELAY_ORIGINS_MAX)) {
    push('relay', origin, { originOnly: true, httpsOnly: true });
  }
  // (d) the coordinator alias — the bootstrap anchor, passed only for the coordinator's row. Origin-form
  // only: unlike a `relay` origin (a REMOTE row's claim, normalized to https by db/parts/14-record-sync.js
  // and held to it here), this value is configuration-derived — `coordinatorAliasOrigin()` builds an https
  // origin from the relay base domain — so an http origin is a harness spelling, not a hostile claim, and
  // its use is still gated by `_originVerified` at every dial site.
  push('alias', aliasOrigin, { originOnly: true });
  // (e) loopback-forward row urls, LAST and never first.
  for (const url of rowUrls) {
    const parsed = _parseHttpUrl(url);
    if (!parsed || !_isLoopbackHostname(parsed.hostname)) continue;
    push('loopback', parsed.url);
  }
  return out;
}

/** The candidate urls only (the shape every dial caller wants). */
function dialUrlsOf(row, opts) {
  return memberDialCandidates(row, opts).map((candidate) => candidate.url);
}

/**
 * What a dial URL IS, independent of the row field it
 * came from: `db/parts/14-record-sync.js:709-711` stores a member's relay origins as the row's
 * `url`/`urls`, so a `row`-kind candidate can BE a relay origin and a field name proves nothing.
 *
 * @param {string} url
 * @param {object|null} row a machine row (db shape or roster member shape)
 * @param {{aliasOrigin?:string}} [opts] the caller's own alias anchor, as `memberDialCandidates`
 * @returns {'lan'|'relay'|'alias'|'loopback'|'other'|null} null = not an http(s) url
 *   'alias'    — origin === opts.aliasOrigin (checked first: the alias is configuration-derived and is
 *                normally a host UNDER the relay base domain, so the relay rules below would claim it)
 *   'relay'    — origin ∈ row.peer.relayOrigins, OR hostname ends with '.' + `_relayBaseDomain(...)`
 *   'lan'      — origin is one of `row.lanTls.urls`' origins AND `row.lanTls.fingerprint` is set
 *   'loopback' — `_isLoopbackHostname(hostname)`
 *   'other'    — anything else (a tailnet name, a raw LAN address with no pin)
 */
function classifyDialUrl(url, row, { aliasOrigin = '' } = {}) {
  const parsed = _parseHttpUrl(url);
  if (!parsed) return null;
  const target = _block(row) || {};
  const peer = _block(target.peer) || {};
  const alias = _parseHttpUrl(aliasOrigin);
  if (alias && alias.origin === parsed.origin) return 'alias';
  const relayOrigins = (Array.isArray(peer.relayOrigins) ? peer.relayOrigins : [])
    .map((origin) => _parseHttpUrl(origin))
    .filter(Boolean);
  if (relayOrigins.some((origin) => origin.origin === parsed.origin)) return 'relay';
  const base = _relayBaseDomain(peer.relayOrigins).toLowerCase();
  if (base && parsed.hostname.toLowerCase().endsWith(`.${base}`)) return 'relay';
  const lanTls = _block(target.lanTls);
  if (lanTls && _text(lanTls.fingerprint, 128)) {
    const pinned = (Array.isArray(lanTls.urls) ? lanTls.urls : [])
      .map((lan) => _parseHttpUrl(lan))
      .filter(Boolean);
    if (pinned.some((lan) => lan.origin === parsed.origin)) return 'lan';
  }
  if (_isLoopbackHostname(parsed.hostname)) return 'loopback';
  return 'other';
}

/**
 * The ONE dial list for
 * member→member APPLICATION traffic — what every route that is not the identity probe dials.
 *
 * An application request reaches the target over its PINNED LAN url, through `peerFetch` /
 * `boundedPeerWsOptions`, which race the LAN against the tunnel (lib/peer-transport.js
 * `_pinnedCreateConnection`, lib/peer-path.js `dialer` — its relay origins are tunnel VIAS, never
 * application endpoints). So off-LAN the request still arrives at the target's LAN listener with every
 * header intact, and the target's handler sees LAN ingress, not plugin ingress.
 *
 * Only a row with NO `lanTls.fingerprint` keeps the relay/alias candidates, and then only because
 * a self-authenticating route (the signed `POST /api/hub-bridge/peer`, `GET /api/instance/manifest`,
 * `/api/reach/attach`) is the one thing it CAN dial. A bearer-only route (`GET /api/sync/manifest`)
 * must pass `bootstrap:false`: it never dials a relay origin or the coordinator alias, on any row.
 *
 * EXCEPTION: the POOL UPLINK's dial
 * plan (`lib/pool-uplink-boot.js` `_poolPlan`) is the caller this option exists for — with it a
 * coordinator row that ALSO holds a pinned LAN fingerprint still names its relay origin / alias as dial
 * candidates. The pin is dead off the home LAN and the uplink's dial is the reach attach / link
 * announce that this change exempts, so the pin must not hide the off-LAN candidate. It is opt-in: only a
 * caller whose dial IS that relay-bearing route passes it, and the peer lane never does.
 *
 * `memberDialCandidates`/`dialUrlsOf` keep their full order for the identity probe
 * (`lib/peer-identity.js` `verifyOriginIdentity` must prove an origin by dialling it directly) and for
 * the tunnel via list (`lib/peer-path.js`).
 *
 * Order: `lan`, `other`, the bootstrap relay/alias candidates, and `loopback` LAST — every candidate is
 * classified by what its URL IS (`classifyDialUrl`), never by the field it came from. Loopback
 * stays last so a dead loopback forward never spends the cycle before a working address.
 *
 * @param {object|null} row a machine row (db shape or roster member shape)
 * @param {{aliasOrigin?:string, bootstrap?:boolean, keepRelayWhenPinned?:boolean}} [opts]
 *        `aliasOrigin` as `memberDialCandidates`; `bootstrap` (default `false`) keeps the
 *        relay/alias candidates for a row with no pin — pass `true` ONLY on a route that authenticates
 *        itself; `keepRelayWhenPinned` (default `false`) additionally keeps them on a PINNED row, for a
 *        caller whose dial IS the relay-bearing route (see below)
 * @returns {Array<{kind:'lan'|'relay'|'alias'|'loopback'|'other', url:string}>} origin-deduped
 */
function applicationDialCandidates(row, { aliasOrigin = '', bootstrap = false, keepRelayWhenPinned = false } = {}) {
  let target = _block(row) || {};
  // A LINK-ONLY row with no live link has no APPLICATION dial list either — see
  // `memberDialCandidates`; `applicationDialCandidates` must never offer even a bootstrap relay/alias
  // for a link-only member (there is nothing to dial until the member dials US). Kept explicit here, not
  // only inherited, so the guard is visible at the site the peer lane reads (`lib/hub-bridge-peer.js`).
  if (linkOnlyRow(target) && !linkedRow(target)) return [];
  // A row a LIVE LINK serves (`linkedRow` — `transport` 'reach'/'uplink') is dialled
  // over that link, never the stale direct-path pins it still carries — the SAME rewrite
  // `bearerDialCandidates` below already applies. WHY IT IS NEEDED HERE: `_machineView`
  // (`lib/machine-registry/parts/01-probe-agent.js` ~:706) re-attaches the row's own `lanTls` to the
  // view even after `viewFields` overlaid `transport`, so without this the two APPLICATION callers
  // (`_dialUrls` for the sync-manifest probe, `peerCandidates` for the hub bridge) order the dead LAN pin
  // FIRST and — because a RESPONSE short-circuits the walk — the request is answered by the stale
  // listener instead of the live link. A non-linked row is exactly the row it always was.
  if (linkedRow(target)) target = linkDialRow(target);
  const lanTls = _block(target.lanTls);
  const pinned = !!(lanTls && _text(lanTls.fingerprint, 128));
  // A pinned row dials its LAN/own/loopback addresses only; a relay origin or the alias stays a
  // bootstrap candidate, and only for a route that authenticates itself.
  //
  // `keepRelayWhenPinned`: the POOL UPLINK
  // exception. `applicationDialCandidates` normally drops the relay/alias for a pinned row because a
  // relay INGRESS refuses an application request — but the uplink's dial is the reach attach /
  // link announce (`GET /api/reach/attach`, `POST /api/reach/links`), the self-authenticating routes
  // are exempt, so a pinned LAN url must not hide the coordinator's off-LAN relay origin: an
  // outbound-only member's coordinator row carries a pinned LAN fingerprint AND the relay origin, and
  // the LAN pin is dead off the home LAN. A caller opts in — the uplink plan is the one such caller —
  // so the peer lane's behaviour is unchanged.
  const allowBootstrap = bootstrap === true && (!pinned || keepRelayWhenPinned === true);
  const out = [];
  for (const candidate of memberDialCandidates(target, { aliasOrigin })) {
    const kind = classifyDialUrl(candidate.url, target, { aliasOrigin });
    if (!kind) continue; // expected: not an http(s) url, so not a dial target
    if ((kind === 'relay' || kind === 'alias') && !allowBootstrap) continue;
    out.push({ kind, url: candidate.url });
  }
  return out.slice(0, CANDIDATES_MAX);
}

/** The application dial urls only (see `applicationDialCandidates`). */
function applicationDialUrlsOf(row, opts) {
  return applicationDialCandidates(row, opts).map((candidate) => candidate.url);
}

// ---------------------------------------------------------------------------------------------
// The LINK-SERVED row — dial the link, never the stale direct-path pins it still carries
// ---------------------------------------------------------------------------------------------

/**
 * Is this row dialled THROUGH a live link (`'reach'` — the grant tunnel — or `'uplink'` — the
 * pool tunnel) rather than over the pool/peer lanes? Read from the row's own view, which is where
 * the link overlays it (`lib/machine-registry-reach.js` `viewFields`: `transport` + the loopback egress
 * as `url`/`urls`). An absent `transport` (every injected/hand-made fixture) is NOT a link.
 *
 * WHY IT DECIDES THE DIAL. A row can pin a `peer.memberKey` and a LAN listener AND be link-reached: a
 * manifest probe that ran BEFORE the link existed persists the member's own peer block and LAN pin
 * (`lib/machine-registry/parts/01-probe-agent.js` ~:1061-1105, `peerSource:'manifest'`), and nothing
 * clears them when the link later overlays the row. The stale LAN listener then answers a request the
 * link should have served (`403 lan_listener_machines_only`), and — because a RESPONSE short-circuits
 * the walk (`lib/remote-machine-proxy.js` `_dialMachineRequest` returns the FIRST response) — the
 * request never reaches the link's egress that the row's own `url` names. MOVED here from
 * lib/fleet-session-lists.js as the ONE spelling; that module imports it back.
 */
function linkedRow(row) {
  if (!row || typeof row !== 'object') return false;
  const transport = _text(row.transport, 40);
  return transport === 'reach' || transport === 'uplink';
}

/**
 * The row a live link serves, rewritten for the dial so the LINK is what gets dialled.
 *
 * The row's own `url`/`urls` (what `viewFields` published: the link's egress) stay exactly as they
 * are; only the at-rest DIRECT-path pins are dropped — `peer` (its `memberKey` and `relayOrigins`) and
 * `lanTls` (the pinned LAN listener). Without this the ordering below dials the pin FIRST and a response
 * from it short-circuits the walk, so the request is answered by a listener that refuses the route
 * (`403 lan_listener_machines_only`) instead of by the live link (captured on a failing run of
 * tests-integration/reverse-reach.test.js: 331/331 legs `status:403`).
 *
 * A clone, so the caller's row object is never mutated (a fan-out re-reads its own list).
 */
function linkDialRow(row) {
  return { ...row, peer: null, lanTls: null };
}

// ---------------------------------------------------------------------------------------------
// The POOL-BEARER dial list — the same order, minus every RELAY-INGRESS address
// ---------------------------------------------------------------------------------------------

// Kinds that ARE a relay ingress. The relay refuses a pool-bearer request, so offering one of
// these to a bearer dial spends a guaranteed refusal and hides the addresses that work.
const RELAY_INGRESS_KINDS = new Set(['relay', 'alias']);

/**
 * The relay-ingress ORIGINS a row names — its advertised `peer.relayOrigins`
 * (normalized https origins) plus the coordinator `aliasOrigin` when the caller passed one. A
 * `row`/`lan` candidate can itself be one of these (a row whose own `url` is a relay origin, or one
 * whose LAN pin advertises the alias), so the bearer filter must test origins, not only kinds.
 */
function _relayIngressOrigins(row, opts) {
  const out = new Set();
  const peer = _block(_block(row) && _block(row).peer) || {};
  for (const origin of (Array.isArray(peer.relayOrigins) ? peer.relayOrigins : [])) {
    const parsed = _parseHttpUrl(origin);
    if (parsed) out.add(parsed.origin);
  }
  const alias = _parseHttpUrl(opts && opts.aliasOrigin);
  if (alias) out.add(alias.origin);
  return out;
}

/**
 * The dial list for a request that CARRIES THE POOL BEARER. It is
 * `memberDialCandidates(row, opts)` with every RELAY-INGRESS address removed:
 *   * kind `relay` — a remote row's advertised relay origin; and
 *   * kind `alias` — the coordinator alias origin;
 *   * and, defensively, any `lan`/`row`/`loopback` candidate whose ORIGIN is one of the row's relay
 *     origins or the alias (a row whose own `url` is a relay origin must not smuggle one in).
 *
 * The relay ingress refuses the pool bearer, so a bearer dial is never offered one; it
 * reaches an off-LAN member through the tunnel under the pinned LAN dial instead.
 *
 * The `loopback` kind is KEPT (only the relay ingresses are removed), unlike a literal
 * `kind === 'lan' || kind === 'row'` filter: the loopback forward
 * (`http://<name>.localhost:<port>`, `lib/loopback-dial.js`) is how an ssh-forward row is dialled on
 * its own host and is NOT a relay ingress, and the ordering keeps it as the last candidate. Dropping it
 * would strand every ssh-forward row.
 *
 * A row a LIVE LINK serves (`linkedRow` — `transport` 'reach'/'uplink') is first rewritten
 * by `linkDialRow`, so its list is ONLY the link's own egress url: the stale `lanTls`/`peer` pins the
 * row still carries can never win the walk. A non-linked row is unchanged.
 *
 * @param {object|null} row
 * @param {{aliasOrigin?:string}} [opts]
 * @returns {Array<{kind:'lan'|'row'|'loopback', url:string}>} max 8, origin-deduped, relay-free
 */
function bearerDialCandidates(row, opts = {}) {
  // A row a LIVE LINK serves (`linkedRow`) is dialled over that link, never the stale
  // direct-path pins it still carries — `linkDialRow` drops `peer`/`lanTls`, so the ONE ordering below
  // offers only the link's own egress url (which flows through as the row's `url`/`urls`). A non-linked
  // row is the row it always was, byte-for-byte.
  // A LINK-ONLY row with no live link has no bearer dial list at all (see memberDialCandidates).
  if (linkOnlyRow(row) && !linkedRow(row)) return [];
  if (linkedRow(row)) row = linkDialRow(row);
  const relayOrigins = _relayIngressOrigins(row, opts);
  return memberDialCandidates(row, opts).filter((candidate) => {
    if (RELAY_INGRESS_KINDS.has(candidate.kind)) return false;
    const parsed = _parseHttpUrl(candidate.url);
    return !(parsed && relayOrigins.has(parsed.origin));
  });
}

// ---------------------------------------------------------------------------------------------
// The coordinator alias anchor
// ---------------------------------------------------------------------------------------------

// The alias is `<slug>.<relay base domain>` — `https://box-b.r.memda.sh`. Both halves are REUSED from
// the code that already owns them, never copied, and neither may be read from the relay plugin: this
// file is inside create-memda's payload, whose loader contract refuses a relative `require` of the
// relay plugin (`../../../plugins/relay... does not resolve to a contained payload file` — the plugin
// ships separately), so a require of it here would be a dangling edge in the installed tree. Instead:
//   * the SLUG comes from the follow reconciler (`lib/phone-origin-follow.js`), which owns it;
//   * the BASE DOMAIN is DERIVED from a relay origin this box already knows — its OWN advertised one
//     first, then any relay origin a caller passes (a machine row's `peer.relayOrigins`, the roster's
//     record of the same value).
//
// LEAF on purpose (dependency-lint, cycle-budget 0): this file may require ONLY pure helpers and
// `lib/phone-origin-follow.js` (itself a leaf) — never `lib/peer-identity.js`, `lib/machine-registry*`
// or `db*`. Reading this box's own relay origins from `lib/peer-identity.js` here closed a 43-node
// `lib/**` cycle (peer-identity → member-dial-candidates → 01-probe-agent → machine-registry → db.js →
// … ), so the OWN origins are passed IN by the caller as an option instead (`ownRelayOrigins`), just
// like `aliasOrigin`; every caller (lib/pool-uplink-boot.js, lib/machine-registry/parts/01-probe-agent.js)
// lazy-requires `lib/peer-identity.js` itself.

/** The follow reconciler, which owns the alias slug and the flag that enables the follow. */
function _phoneOriginFollow() {
  return require('./phone-origin-follow');
}

/**
 * The relay base domain of ONE origin: its hostname minus the first label, which is the alias slug's
 * slot (`https://a.r.example.test` → `r.example.test`). `''` for a non-https origin, and for a host
 * with fewer than three labels — `https://r.memda.sh` carries no slug slot, so it names no base.
 */
function _relayBaseDomainOf(origin) {
  const parsed = _parseHttpUrl(origin);
  if (!parsed || !/^https:\/\//i.test(parsed.url)) return '';
  const labels = parsed.hostname.split('.');
  if (labels.length < 3) return '';
  return _text(labels.slice(1).join('.'), 200);
}

/**
 * The relay base domain for the alias: the origins are tried in the order the caller gave them —
 * this box's own advertised origin first (`ownRelayOrigins`, the strongest claim), then the coordinator
 * row's `peer.relayOrigins` (another box's claim, kept only as the fallback). `''` when none names one,
 * so there is no alias and the caller simply gets one fewer candidate.
 */
function _relayBaseDomain(origins) {
  for (const origin of Array.isArray(origins) ? origins : []) {
    const base = _relayBaseDomainOf(origin);
    if (base) return base;
  }
  return '';
}

/**
 * The follow slug the box already holds: the reconciler's own reader of the configured follow slug
 * (`activePhoneOriginStatus().slug` — the policy `phoneOrigin`, else its default), else the
 * reconciler's documented `DEFAULT_SLUG`. There is deliberately no second copy of the constant here.
 */
function _followSlug() {
  try {
    const follow = _phoneOriginFollow();
    const status = typeof follow.activePhoneOriginStatus === 'function' ? follow.activePhoneOriginStatus() : null;
    return _text(status && status.slug, 40) || _text(follow.DEFAULT_SLUG, 40) || 'mac';
  } catch {
    return 'mac'; // expected: no follow wiring in this tree ⇒ the documented default
  }
}

/**
 * The coordinator alias origin — `https://${slug}.${baseDomain}` — where `slug` is the follow
 * slug the box already holds and the base domain is derived from a relay origin this box already knows.
 * The origins are passed IN (this module is a LEAF and never reads `lib/peer-identity.js` itself): the
 * caller's own advertised origins first (`opts.ownRelayOrigins`), then the coordinator row's
 * `peer.relayOrigins` (`opts.relayOrigins`) as the fallback. `''` when the relay follow is disabled or
 * no relay origin is known, so the caller simply gets one fewer candidate.
 *
 * @param {{relayOrigins?:string[], ownRelayOrigins?:string[]}} [opts] relay origins to derive the base
 *        domain from, in priority order — this box's own first, then the row's claim
 * @returns {string}
 */
function coordinatorAliasOrigin({ relayOrigins = [], ownRelayOrigins = [] } = {}) {
  try {
    const { boolFlag } = require('./env-flags');
    const follow = _phoneOriginFollow();
    if (boolFlag(follow.FLAG, true) !== true) return '';
    const base = _relayBaseDomain([...ownRelayOrigins, ...relayOrigins]);
    if (!base) return '';
    const slug = _followSlug();
    if (!slug) return '';
    return `https://${slug}.${base}`;
  } catch {
    return ''; // expected: no alias anchor when the follow wiring is unavailable
  }
}

/**
 * Relay traffic budget: the RELAY hostnames a row dials — the hostnames of its
 * `peer.relayOrigins`, plus the relay base domain derived from them (the `classifyDialUrl` relay
 * rule's suffix anchor). This is the ONE source of "what is a relay host for this row", exported so
 * `lib/peer-transport.js` `classifyVia` never keeps a second list that could drift. Always an array,
 * empty when the row names no relay origin; never throws.
 *
 * @param {object|null} row a machine row (db shape or roster member shape)
 * @returns {string[]} lowercase hostnames: exact origin hosts first, then the base domain
 */
function relayHostnamesOf(row) {
  const target = _block(row) || {};
  const peer = _block(target.peer) || {};
  const origins = Array.isArray(peer.relayOrigins) ? peer.relayOrigins : [];
  const hosts = [];
  for (const origin of origins) {
    const parsed = _parseHttpUrl(origin);
    const hostname = parsed ? parsed.hostname.toLowerCase() : '';
    if (hostname && !hosts.includes(hostname)) hosts.push(hostname);
  }
  const base = _relayBaseDomain(peer.relayOrigins).toLowerCase();
  if (base && !hosts.includes(base)) hosts.push(base);
  return hosts;
}

module.exports = {
  memberDialCandidates,
  bearerDialCandidates,
  linkedRow,
  linkDialRow,
  linkOnlyRow,
  normalizeReachMark,
  dialUrlsOf,
  applicationDialCandidates,
  applicationDialUrlsOf,
  classifyDialUrl,
  relayHostnamesOf,
  coordinatorAliasOrigin,
  _isLoopbackHostname,
  CANDIDATES_MAX,
  RELAY_ORIGINS_MAX,
  LINK_ONLY_REACH,
};
