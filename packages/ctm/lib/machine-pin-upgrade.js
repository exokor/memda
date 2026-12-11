'use strict';

// THE HUB-SIDE LAN PIN — the pin a hub must hold for a box that DIALLED IT.
//
// THE DEFECT. Pairing runs in two directions and only ONE of them ever wrote a LAN pin:
//
//   * box offers, hub joins: the hub holds the
//     join code, dials the box and PROVES the box's leaf with its own bare-TLS tag check
//     (`lib/api/machine-directory-pairing.js` `_tagCheck`), then stores `lanTls` on the box's row.
//     `lib/peer-transport.js` `pinFor` then pins every later private-LAN https dial to that box.
//   * hub offers, box joins (`ctm-pool invite` on the hub, `ctm-pool join` on the box): the box
//     redeems the hub's code and the hub stores a row for the box WITHOUT any pin. The hub's later
//     private-LAN https dial to that box is refused `machine_tls_pin_missing` before a socket opens.
//
// THE FIX, AND ITS TRUST BOUNDARY. The hub proves the box's leaf with a handshake IT performs
// (`proveLanLeaf`, the same bare-TLS read `_tagCheck` uses) and pins it ONLY when that handshake
// PROVES a leaf equal to the one the box DECLARED in its own entry of the join body — the very entry
// that arrived in the request authenticated by the single-use code only the hub minted. The expected
// value is compared SPKI-first (spki when both sides carry one, else the certificate fingerprint,
// normalised), exactly as the box-offers path binds the box's SPKI to the code (`joinTag`).
//
// WHY THE DECLARATION IS LOAD-BEARING. Without it, the pin would be trust-on-first-use: a
// LAN attacker who ARP-spoofs the box's advertised address between the join and the proof dial would
// get THEIR leaf pinned, and the hub would then trust the attacker for good. Binding the proof to the
// code-holder's declaration removes that: a leaf that does not match what the code-holder declared is
// never pinned, so a spoofed address buys the attacker nothing but an unpinned row.
//
// The stored pin is the PROVEN leaf's — never a value the box merely sent unproven — written in the
// ONE `lanTls` shape `pinFor` already enforces, so there is no second pin path.
//
// UPGRADE, NEVER CUT OFF. A row that already carries a pin is left EXACTLY as it is (this module never
// replaces a pin — a mismatched leaf is refused by `pinFor` during a dial, as today). A proof that
// fails, MISMATCHES the declaration, or finds no declaration at all writes NOTHING and reports a
// reason (`machine_lan_pin_mismatch_at_join` / `machine_lan_pin_undeclared`): the row stays unpinned
// and usable, exactly as it was. There is no TOFU fallback.
//
// LEAF-NESS. Requires only `./peer-transport` (itself a leaf) and node built-ins, so every caller —
// `lib/api/machine-pairing.js`'s join receiver and `lib/api/machine-directory-pairing.js`'s tag check —
// stays free of a dependency cycle.

const tls = require('node:tls');
const peerTransport = require('./peer-transport');

// The proof dial's bound. A box that just joined is reachable, so this is a floor for a black-holed
// LAN address rather than a budget: it only has to outlast a handshake, never a request body.
const DEFAULT_PROOF_TIMEOUT_MS = 5000;

/** `AA:BB:…` and `aabb…` are the same fingerprint — the one normalisation `pinFor` compares in. */
function normalizeFingerprint(value) {
  return String(value === undefined || value === null ? '' : value).replace(/[\s:]/g, '').toLowerCase();
}

function _parse(url) {
  try {
    return new URL(String(url === undefined || url === null ? '' : url));
  } catch {
    return null; // expected: an unparsable url is never a LAN dial — the caller's own transport dials it
  }
}

/**
 * The parsed url when `url` is a PRIVATE LAN `https` dial, else null — the same rule (and the same
 * `isLanHost` test seam) `lib/api/machine-directory-pairing.js` `_lanHttpsDial` applies, so both
 * sides of pairing classify an address identically. A private-LAN `http:` url is NOT one of these:
 * it carries no pin and is refused before a socket by the transport's plaintext rule.
 *
 * @param {string} url
 * @param {Function} [isLanHost] the test seam (`hostname => boolean`); production passes none
 * @returns {URL|null}
 */
function lanHttpsDial(url, isLanHost) {
  const parsed = _parse(url);
  if (!parsed || parsed.protocol !== 'https:') return null;
  const lan = typeof isLanHost === 'function'
    ? isLanHost(parsed.hostname) === true
    : peerTransport.isPrivateLanHost(parsed.hostname);
  return lan ? parsed : null;
}

/** The first private-LAN `https` url in `urls` (deduped, trailing slashes stripped), or ''. */
function firstLanDial(urls, isLanHost) {
  const seen = new Set();
  for (const raw of Array.isArray(urls) ? urls : []) {
    const url = String(raw === undefined || raw === null ? '' : raw).trim().replace(/\/+$/, '');
    if (!url || seen.has(url)) continue;
    seen.add(url);
    if (lanHttpsDial(url, isLanHost)) return url;
  }
  return '';
}

/**
 * ONE bare TLS read of `url` — the leaf is read off the handshake itself and the
 * socket is destroyed before a single HTTP request byte, so nothing reaches the peer on this dial.
 *
 * `rejectUnauthorized: false` because the PIN (what this returns), not a trust store, is what the
 * caller records: the chain is proven a moment later by the transport's own pinned dial.
 *
 * @param {string} url
 * @param {{timeoutMs?:number}} [options] the handshake bound
 * @returns {Promise<{ok:true, fingerprint:string, spki:string} | {ok:false, code:string}>} `fingerprint`
 *          the PROVEN leaf's 64-hex certificate fingerprint (the value `pinFor` compares), `spki` its
 *          64-hex SPKI hash ('' when the leaf carried no parseable public key)
 */
function proveLanLeaf(url, { timeoutMs = DEFAULT_PROOF_TIMEOUT_MS } = {}) {
  const parsed = _parse(url);
  if (!parsed) return Promise.resolve({ ok: false, code: 'machine_unreachable' }); // expected: an unparsable url is never dialled
  const port = Number(parsed.port) || 443;
  return new Promise((resolve) => {
    let settled = false;
    let socket = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      // The socket is torn down the moment the leaf is read — the proof never writes a request byte.
      try { if (socket) socket.destroy(); } catch { /* expected: an already-closed socket needs no second destroy */ }
      resolve(result);
    };
    try {
      // `servername: ''` disables SNI: a LAN dial targets an IP literal, and no SNI is owed to it.
      const bound = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.trunc(timeoutMs) : DEFAULT_PROOF_TIMEOUT_MS;
      const signal = AbortSignal.timeout(bound);
      socket = tls.connect({ host: parsed.hostname, port, servername: '', rejectUnauthorized: false, signal }, () => {
        let cert = null;
        try { cert = socket.getPeerCertificate(false); } catch { cert = null; } // expected: a socket with no parseable leaf proves nothing
        const fingerprint = normalizeFingerprint(cert && cert.fingerprint256);
        if (!fingerprint) { finish({ ok: false, code: 'machine_lan_pin_unproven' }); return; }
        finish({ ok: true, fingerprint, spki: peerTransport.presentedSpki(cert) });
      });
      // expected: a refused/timed-out/aborted handshake is a failed proof for this url, never a throw
      socket.once('error', () => finish({ ok: false, code: 'machine_unreachable' }));
    } catch {
      finish({ ok: false, code: 'machine_unreachable' }); // expected: a synchronous tls.connect throw is a failed proof
    }
  });
}

/**
 * The EXPECTED pin a code-holder DECLARED in its own join entry: `{fingerprint, spki?, urls?}`, the
 * values normalised so a `AA:BB:…` fingerprint and a lowercase one compare equal. Returns null when
 * the block carries no usable fingerprint — an absent/blank declaration is "undeclared", never a
 * wildcard (there is no trust-on-first-use fallback).
 *
 * @param {object|null|undefined} value the `lanTls` block off the join body's self entry
 * @returns {{fingerprint:string, spki:string, urls:string[]}|null}
 */
function declaredPin(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  if (!source) return null;
  const fingerprint = normalizeFingerprint(source.fingerprint);
  if (!fingerprint) return null;
  const urls = [];
  for (const raw of Array.isArray(source.urls) ? source.urls : []) {
    const url = String(raw === undefined || raw === null ? '' : raw).trim().replace(/\/+$/, '');
    if (url && !urls.includes(url)) urls.push(url);
  }
  return { fingerprint, spki: normalizeFingerprint(source.spki), urls };
}

/**
 * Does the PROVEN leaf equal the DECLARED one? SPKI-first when BOTH sides carry one (the box-offers
 * path's own binding), else the certificate fingerprint — either way normalised, so the two
 * sides never disagree about whitespace or case.
 */
function _matchesDeclaration(proof, declared) {
  if (declared.spki && proof.spki) return declared.spki === normalizeFingerprint(proof.spki);
  return declared.fingerprint === normalizeFingerprint(proof.fingerprint);
}

/** The row this machine already holds for `instanceId`, or null. Never throws. */
function _rowFor(db, instanceId) {
  try {
    const rows = db && typeof db.listMachineRows === 'function' ? db.listMachineRows() : [];
    return (Array.isArray(rows) ? rows : []).find((row) => String((row && row.instanceId) || '') === instanceId) || null;
  } catch {
    return null; // expected: an unreadable registry means there is no row to write a pin onto
  }
}

/**
 * Prove `urls`' first private-LAN `https` origin with a handshake THIS process
 * performs, and store the proven leaf as `row.lanTls = {fingerprint, spki?, urls:[url]}` — the ONE
 * shape `lib/peer-transport.js` `pinFor`/`pinnedDialOptions` already enforce — but ONLY when it
 * equals `declared` (the code-holder's own pin). No declaration or a mismatch writes nothing.
 *
 * The write re-states the row's PERSISTED identity fields (url, displayName, enabled, memdaUrl)
 * because `upsertMachineRow` overwrites `url` unconditionally and keeps a stored value only for an
 * empty incoming one; a pin-only write must therefore never look like a re-point (see
 * `lib/machine-registry/parts/01-probe-agent.js`'s pin-only write for the same rule).
 *
 * NEVER CUTS OFF. A row that already holds a pin is left exactly as it is (a mismatched leaf is
 * refused by `pinFor` during a dial, as today); a failed proof writes NOTHING and reports its reason.
 *
 * @param {{instanceId:string, declared?:object|null, urls?:string[], row?:object|null, db?:object|null,
 *          isLanHost?:Function|null, timeoutMs?:number, log?:Function|null}} params
 *          `declared` is the code-holder's OWN `lanTls` block off the join body's self entry — the
 *          EXPECTED value the proof must equal. Absent/blank → `machine_lan_pin_undeclared`, no
 *          fallback. A proven leaf that differs → `machine_lan_pin_mismatch_at_join`, nothing written.
 * @returns {Promise<{pinned:boolean, code?:string, url?:string, fingerprint?:string, spki?:string}>}
 */
async function proveAndPinLanTls({
  instanceId, declared = null, urls = [], row = null, db = null, isLanHost = null,
  timeoutMs = DEFAULT_PROOF_TIMEOUT_MS, log = null,
} = {}) {
  const id = String(instanceId === undefined || instanceId === null ? '' : instanceId);
  if (!id) return { pinned: false, code: 'machine_row_missing' };
  const stored = row || _rowFor(db, id);
  // The pin is filled in, never replaced — a row that already holds one is left untouched,
  // whatever the declaration says (a mismatched leaf is refused by `pinFor` during a dial, as today).
  if (normalizeFingerprint(stored && stored.lanTls && stored.lanTls.fingerprint)) return { pinned: false, code: 'machine_lan_pin_present' };
  // No declaration, no pin. An older box (or one with no LAN https) declares nothing, and
  // this module NEVER falls back to trust-on-first-use — a spoofed address would otherwise be pinned.
  const expected = declaredPin(declared);
  if (!expected) return { pinned: false, code: 'machine_lan_pin_undeclared' };
  // The box's dial list is the row's own (what every later read dials) — the join body's list is the
  // fallback for a caller that has not written the row yet.
  const candidates = [...(stored && Array.isArray(stored.urls) ? stored.urls : []), ...(Array.isArray(urls) ? urls : [])];
  // The declared block names the address to prove (`members[0].urls[0]`-style, LAN-first); prove that
  // one when it is a private-LAN https origin the row also dials, else the row's own first LAN dial.
  const declaredUrl = firstLanDial(expected.urls, isLanHost);
  const url = (declaredUrl && candidates.map((raw) => String(raw || '').trim().replace(/\/+$/, '')).includes(declaredUrl))
    ? declaredUrl
    : firstLanDial(candidates, isLanHost);
  // The same rule as today: a plain-http or off-LAN address carries no pin — the caller's dial is
  // refused by the transport's own rules and there is nothing here to prove.
  if (!url) return { pinned: false, code: 'machine_lan_pin_not_lan' };
  if (!stored) return { pinned: false, code: 'machine_row_missing' };
  const proof = await proveLanLeaf(url, { timeoutMs });
  if (!proof.ok) {
    if (typeof log === 'function') log(`[machine-pin-upgrade] LAN pin proof failed for ${id.slice(0, 8)}: ${proof.code} ${url}`);
    return { pinned: false, code: proof.code };
  }
  // THE BINDING: the leaf the hub proved must equal the one the code-holder declared, or nothing is
  // written — the join still succeeds and the row stays unpinned (never cut off).
  if (!_matchesDeclaration(proof, expected)) {
    if (typeof log === 'function') {
      log(`[machine-pin-upgrade] LAN pin mismatch at join for ${id.slice(0, 8)}: declared ${expected.fingerprint.slice(0, 8)} / proven ${normalizeFingerprint(proof.fingerprint).slice(0, 8)}`);
    }
    return { pinned: false, code: 'machine_lan_pin_mismatch_at_join', url };
  }
  if (!db || typeof db.upsertMachineRow !== 'function') return { pinned: false, code: 'machine_row_missing' };
  const lanTls = { fingerprint: proof.fingerprint, ...(proof.spki ? { spki: proof.spki } : {}), urls: [url] };
  // The write can never be fatal to the caller's own act: the row already exists and stays usable.
  try {
    await db.upsertMachineRow({
      instanceId: id,
      displayName: String((stored && stored.displayName) || ''),
      url: String((stored && stored.url) || url).replace(/\/+$/, ''),
      memdaUrl: String((stored && stored.memdaUrl) || '').replace(/\/+$/, ''),
      enabled: stored && stored.enabled !== undefined ? stored.enabled : 1,
      lanTls,
    });
  } catch (error) {
    if (typeof log === 'function') log(`[machine-pin-upgrade] LAN pin write failed for ${id.slice(0, 8)}:`, (error && error.message) || error);
    return { pinned: false, code: 'machine_lan_pin_write_failed' };
  }
  return { pinned: true, url, fingerprint: proof.fingerprint, spki: proof.spki || '' };
}

/**
 * Prove and pin the LAN leaf of the JOIN SOURCE named by a join/adopt body —
 * the ONE body-reading seam both join callers (`lib/api/machine-pairing.js` handleJoin and
 * `lib/api/machine-pool.js` handleAdoptInvite) share, so there is a single proof path and neither
 * re-implements "whose row, which declaration".
 *
 * The source is `body.primary.instanceId` (the entry `buildJoinMembers`/`rosterMembers` pushes
 * first), falling back to `body.members[0]`. Its OWN `lanTls` is the EXPECTED declaration (the
 * value carried in the request the caller authenticated) and its `urls` the addresses to prove.
 * ONLY that one row is touched — a third-party member in the same body is never pinned from
 * another machine's declaration.
 *
 * NEVER THROWS and NEVER FAILS ITS CALLER: the join/adoption is already applied by the time this
 * runs, so a proof fault is logged and reported, never echoed. See `proveAndPinLanTls` for the
 * proof/pin rules (mismatch/undeclared/failed writes nothing; an existing pin is never replaced).
 *
 * @param {object} body the join/adopt body (`{members, primary}`)
 * @param {{db?:object|null, isLanHost?:Function|null, registry?:object|null, log?:Function|null,
 *          timeoutMs?:number}} [deps]
 * @returns {Promise<{pinned:boolean, code?:string, url?:string, fingerprint?:string, spki?:string}>}
 */
async function proveJoinSourceLanPin(body, {
  db = null, isLanHost = null, registry = null, log = null, timeoutMs = DEFAULT_PROOF_TIMEOUT_MS,
} = {}) {
  const members = Array.isArray(body && body.members) ? body.members : [];
  const primaryId = String((body && body.primary && body.primary.instanceId) || '');
  const sourceId = (primaryId || String((members[0] && members[0].instanceId) || '')).trim();
  if (!sourceId) return { pinned: false, code: 'machine_row_missing' };
  const entry = members.find((member) => member && String(member.instanceId || '') === sourceId) || null;
  const declared = entry && entry.lanTls ? entry.lanTls : null;
  const urls = entry && Array.isArray(entry.urls) ? entry.urls : [];
  try {
    const result = await proveAndPinLanTls({ instanceId: sourceId, declared, urls, db, isLanHost, timeoutMs, log });
    if (result && result.pinned && registry && typeof registry.noteRegistryChanged === 'function') {
      registry.noteRegistryChanged();
    }
    return result;
  } catch (error) {
    // REPORT: the caller's own act (the join/adoption) has already succeeded and is never undone by
    // a proof fault; the fault is logged and reported by name, never re-thrown. `console.error` is
    // the fallback a handler with no logger seam (lib/api/machine-pool.js) gets, as `_logError` does.
    const report = typeof log === 'function' ? log : console.error;
    report('[machine-pin-upgrade] LAN pin proof for the join source failed:', (error && error.message) || error);
    return { pinned: false, code: 'machine_lan_pin_proof_failed' };
  }
}

module.exports = {
  DEFAULT_PROOF_TIMEOUT_MS,
  normalizeFingerprint,
  declaredPin,
  lanHttpsDial,
  firstLanDial,
  proveLanLeaf,
  proveAndPinLanTls,
  proveJoinSourceLanPin,
};
