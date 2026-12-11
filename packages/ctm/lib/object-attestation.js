'use strict';

// ORIGIN-SIGNED OBJECT REFERENCES — a quoted `rul_…` / `g_…` id travels with the origin's own
// signature, so the machine that reads the words can check the ROW instead of guessing from its own
// store.
//
// WHY. Program rulings and grants live in exactly one machine's program store, and neither table records
// which machine that is. A session on an off-LAN member can be asked a question citing a ruling id it
// does not hold; that member's CTM reads only ITS own store (lib/program/reference-notes.js), so it
// footnotes "not found — do not treat it as a design rule or grant" and the target answers
// needs_owner. That costs an extra round trip — exactly what ruling ids exist to prevent. The reply
// direction fails the same way for a grant the replier holds.
//
// THE MECHANISM (OCSP stapling, not OCSP lookup). A live fetch from the receiver to the origin needs
// receiver→origin reach, which a relay/LAN pool does not guarantee (reach can be one-way). So the
// SENDER staples: at the one moment the leg is proven, the sending CTM (never the agent) signs a
// record for each cited id with the origin member's Ed25519 key (lib/peer-identity.js) and ships it on
// the same leg as the message. The receiver verifies the bytes against the key IT pins for
// `record.origin` (machines.peer_json.memberKey) and renders a footnote from the verified record only.
//
// NO AUTHORITY TRANSFERS. Nothing here authorizes anything: a verified remote grant renders as
// a DESCRIPTION ("it is not your grant") and `checkGrant` on the reader still answers from its own
// store. lib/program/grants.js, lib/program/owner-auth.js and lib/program/rulings.js never require
// this module — a source test pins that.
//
// PURE apart from (a) the injected readers, (b) the injected `sendToMachine` the home fetch uses and
// (c) the Ed25519 primitive. Every failure degrades to a marker or a typed reason, never a throw.

const crypto = require('node:crypto');

const { MAX_SKEW_MS, memberKeyObject, loadMemberIdentity } = require('./peer-identity');
// Names this module's citation grammar reader: the same two patterns and the same five-note cap
// lib/program/reference-notes.js renders from, imported rather than re-spelled.
const { RULING_REF_RE, GRANT_REF_RE, REF_NOTES_MAX } = require('./program/reference-notes');

// The one domain separator. Signed bytes are `ATTEST_DOMAIN + '\n' + canonicalJson(record)`, so
// an object attestation can never be replayed as any other signature this machine makes (the same
// domain-separation discipline lib/peer-identity.js#LAN_IDENTITY_PROOF_DOMAIN uses).
const ATTEST_DOMAIN = 'ctm-object-attestation-v1';
// The acceptance window — a record older than this, or dated further than MAX_SKEW_MS into the
// future, is `stale`.
const ATTEST_MAX_AGE_MS = 600_000;
// The render clip, NOT a signing limit — the record carries the row's own text.
const ATTEST_TEXT_MAX = 280;
// The home fetch's own deadline (the op is read-only; a refusal is a marker, not a retry).
const ATTEST_DEADLINE_MS = 8_000;

const VERDICT = Object.freeze({ VERIFIED: 'verified', NOT_FOUND: 'not_found', UNVERIFIABLE: 'unverifiable' });
// The EIGHT reasons, in verifyEntry's precedence order.
const REASON = Object.freeze({
  ORIGIN_UNREACHABLE: 'origin_unreachable',
  UNHELD: 'unheld',
  NO_RECORD: 'no_record',
  ID_MISMATCH: 'id_mismatch',
  NO_PINNED_KEY: 'no_pinned_key',
  BAD_SIGNATURE: 'bad_signature',
  ASK_MISMATCH: 'ask_mismatch',
  STALE: 'stale',
});

// The registry: one entry per citation kind, each naming the reader dep that answers for it.
const KINDS = Object.freeze({
  ruling: { re: RULING_REF_RE, read: 'readRuling' },
  grant: { re: GRANT_REF_RE, read: 'readGrant' },
});

// Anchored copies of the exported grammar (the originals are `/g` — `.test()` on one would advance a
// shared `lastIndex`, and this module matches single ids).
const RULING_ID_RE = new RegExp(`^(?:${RULING_REF_RE.source})$`);
const GRANT_ID_RE = new RegExp(`^(?:${GRANT_REF_RE.source})$`);

/** `ruling` | `grant` | null for one id. Never throws. */
function kindOf(id) {
  const value = String(id === undefined || id === null ? '' : id);
  if (RULING_ID_RE.test(value)) return 'ruling';
  if (GRANT_ID_RE.test(value)) return 'grant';
  return null;
}

/**
 * RFC 8785 subset: sorted keys, no whitespace, FLAT — string, finite integer or null per field.
 * A float, an array, a nested object, `undefined` or a non-object throws TypeError, so a record shape
 * outside the contract can never be signed and then silently changed on the wire.
 * Key order independent: two objects with the same fields canonicalize to the same bytes.
 * @param {object} value
 * @returns {string}
 */
function canonicalJson(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('canonicalJson: a plain object is required');
  }
  const parts = [];
  for (const key of Object.keys(value).sort()) {
    const item = value[key];
    const label = JSON.stringify(key);
    if (item === null) { parts.push(`${label}:null`); continue; }
    if (typeof item === 'string') { parts.push(`${label}:${JSON.stringify(item)}`); continue; }
    if (typeof item === 'number' && Number.isInteger(item)) { parts.push(`${label}:${item}`); continue; }
    if (item === undefined) throw new TypeError(`canonicalJson: ${key} is undefined`);
    if (typeof item === 'number') throw new TypeError(`canonicalJson: ${key} is not a finite integer`);
    throw new TypeError(`canonicalJson: ${key} is not a string, integer or null`);
  }
  return `{${parts.join(',')}}`;
}

/** The signed bytes of one record: `ATTEST_DOMAIN + '\n' + canonicalJson(record)`. Throws TypeError. */
function signingBytes(record) {
  return Buffer.from(`${ATTEST_DOMAIN}\n${canonicalJson(record)}`, 'utf8');
}

/** `null`-safe string normalization — the store hands NULL columns and undefined rows alike. */
function textOrNull(value) {
  if (value === undefined || value === null) return null;
  const text = String(value);
  return text === '' ? null : text;
}

/** An integer field, or null when the row has none (never a float: canonicalJson refuses those). */
function intOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

/** The scope LABEL for one scope, through the injected reader — a decoration, never a decision. */
function labelOf(scope, deps) {
  const reader = typeof deps.programLabel === 'function'
    ? deps.programLabel
    : (deps.readers && typeof deps.readers.programLabel === 'function' ? deps.readers.programLabel : null);
  if (!reader) return null;
  try {
    const value = reader(String(scope === undefined || scope === null ? '' : scope));
    return textOrNull(value);
  } catch (error) {
    // REPORT: a label reader's fault costs the readable name, never the record (keeps the raw id).
    console.error('[object-attestation] program label read failed:', (error && error.message) || error);
    return null;
  }
}

/**
 * One field-ordered read through the injected row reader. A MISSING reader is a miss, and a reader
 * that throws is a miss too (REPORT): the record then says `not_found`, which is the safe direction —
 * an unreadable row is never rendered as an approval.
 */
function readRow(reader, id) {
  if (typeof reader !== 'function') return null;
  try {
    return reader(String(id)) || null;
  } catch (error) {
    console.error('[object-attestation] reference read failed:', (error && error.message) || error);
    return null;
  }
}

/**
 * The record for ONE id, from this machine's own store. Never throws; returns null when the id
 * is neither a ruling nor a grant shape (the caller then staples no entry at all).
 *
 * A miss is itself a RECORD (`status:'not_found'`): the origin's signed "I do not hold it" is the only
 * thing that may ever be rendered as "not found" on the far side (the tri-state).
 *
 * @param {string} id rul_… | g_…
 * @param {{readers?:{readRuling?:Function, readGrant?:Function, programLabel?:Function},
 *          programLabel?:Function, selfInstanceId?:string, askId?:string, purpose?:string, now?:number}} deps
 * @returns {object|null}
 */
function buildRecord(id, deps = {}) {
  const kind = kindOf(id);
  if (!kind) return null;
  const readers = deps.readers && typeof deps.readers === 'object' ? deps.readers : deps;
  const at = Number.isFinite(Number(deps.now)) ? Math.trunc(Number(deps.now)) : Date.now();
  const base = {
    v: 1,
    kind,
    id: String(id),
    origin: String(deps.selfInstanceId === undefined || deps.selfInstanceId === null ? '' : deps.selfInstanceId),
    ask_id: String(deps.askId === undefined || deps.askId === null ? '' : deps.askId),
    purpose: String(deps.purpose === undefined || deps.purpose === null ? '' : deps.purpose),
    attested_at: new Date(at).toISOString(),
  };
  if (kind === 'ruling') {
    const row = readRow(readers.readRuling, id);
    if (!row) return { ...base, status: 'not_found' };
    const revokedAt = textOrNull(row.revokedAt);
    return {
      ...base,
      status: revokedAt ? 'withdrawn' : 'active',
      scope: textOrNull(row.scope),
      scope_label: labelOf(row.scope, deps),
      version: intOrNull(row.version),
      text_verbatim: textOrNull(row.textVerbatim),
      said_at: textOrNull(row.saidAt),
      filed_by_line: textOrNull(row.filedByLine),
      revoked_at: revokedAt,
      revoked_by_line: textOrNull(row.revokedByLine),
      revoke_reason: textOrNull(row.revokeReason),
    };
  }
  const row = readRow(readers.readGrant, id);
  if (!row) return { ...base, status: 'not_found' };
  // A grant record carries NO `attestation_json` and NO `target_json` — the owner's words and a
  // remote action description have no business in a footnote.
  return {
    ...base,
    status: textOrNull(row.state) || 'unknown',
    program_id: textOrNull(row.programId),
    program_label: labelOf(row.programId, deps),
    action: textOrNull(row.action),
    label: textOrNull(row.label),
    state: textOrNull(row.state),
    expires_at: textOrNull(row.expiresAt),
    max_uses: intOrNull(row.maxUses),
    consumed_uses: intOrNull(row.consumedUses),
    created_at: textOrNull(row.createdAt),
  };
}

/**
 * `{record, sig}` where `sig` is the base64 Ed25519 signature over the domain-separated
 * canonical bytes. `null` when this machine has no identity (or the record is outside the contract) —
 * an unsigned entry is never sent, so the far side can never mistake one for a verified row.
 * @param {object} record
 * @param {{identity?:object}} [opts]
 * @returns {{record:object, sig:string}|null}
 */
function signRecord(record, opts = {}) {
  try {
    const identity = opts.identity || loadMemberIdentity();
    if (!identity || !identity.privateKey) return null;
    const sig = crypto.sign(null, signingBytes(record), identity.privateKey).toString('base64');
    return { record, sig };
  } catch (error) {
    // REPORT: a record this machine cannot sign is DROPPED (no entry) rather than sent unsigned — the
    // far side then reads `no_record`, which is honest, instead of `bad_signature`.
    console.error('[object-attestation] sign failed:', (error && error.message) || error);
    return null;
  }
}

/** `keyFor(instanceId)` wrapped so a throwing lookup is "no pinned key", never a failed verification. */
function pinnedKeyFor(keyFor, instanceId) {
  if (typeof keyFor !== 'function') return '';
  try {
    return String(keyFor(String(instanceId)) || '').trim();
  } catch (error) {
    // REPORT: the registry is a decoration for the verifier — a fault is `no_pinned_key`.
    console.error('[object-attestation] member key read failed:', (error && error.message) || error);
    return '';
  }
}

/** The record minus its version marker — the `row` a renderer reads. Never the signature, never `v`. */
function rowOf(record) {
  const row = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === 'v') continue;
    row[key] = value;
  }
  return row;
}

/**
 * Verify ONE stapled entry. Never throws. The precedence is exact and first-failure-wins, so
 * each of the eight reasons has exactly one input:
 *
 *   marker unreachable → origin_unreachable   marker unheld → unheld
 *   no record/sig → no_record                 record.id ≠ citedId → id_mismatch
 *   no pinned key → no_pinned_key             bad signature → bad_signature
 *   record.ask_id ≠ askId → ask_mismatch      outside the window → stale
 *   record.status 'not_found' → not_found     else → verified
 *
 * The origin is always `record.origin` for a signed entry and `entry.origin` for a marker.
 * @param {{record?:object, sig?:string, id?:string, status?:string, origin?:string}} entry
 * @param {{citedId:string, askId:string, keyFor?:Function, now?:number}} ctx
 * @returns {{id:string, verdict:string, reason?:string, origin:string, row?:object}}
 */
function verifyEntry(entry, ctx = {}) {
  const e = entry && typeof entry === 'object' ? entry : {};
  const citedId = String(ctx.citedId === undefined || ctx.citedId === null ? '' : ctx.citedId);
  const askId = String(ctx.askId === undefined || ctx.askId === null ? '' : ctx.askId);
  const now = Number.isFinite(Number(ctx.now)) ? Math.trunc(Number(ctx.now)) : Date.now();
  const id = String(e.id || (e.record && e.record.id) || citedId);
  const origin = String(e.origin || (e.record && e.record.origin) || '');
  const failed = (reason) => ({ id, verdict: VERDICT.UNVERIFIABLE, reason, origin });
  // (1)/(2) a marker: this machine never held it, or could not ask the home that does.
  if (e.status === 'unreachable') return failed(REASON.ORIGIN_UNREACHABLE);
  if (e.status === 'unheld') return failed(REASON.UNHELD);
  const record = e.record && typeof e.record === 'object' ? e.record : null;
  const sig = typeof e.sig === 'string' ? e.sig : '';
  // (3) nothing to check: the sender stapled no origin record for this id.
  if (!record || !sig) return failed(REASON.NO_RECORD);
  // (4) the record names a different object than the text does.
  if (String(record.id === undefined || record.id === null ? '' : record.id) !== citedId) return failed(REASON.ID_MISMATCH);
  const originOfRecord = String(record.origin === undefined || record.origin === null ? '' : record.origin);
  // (5) this machine has no USABLE pinned key for the record's origin, so it cannot check anything: an
  // absent pin and an unparsable one are the same answer here (`no_pinned_key`), because the fault is
  // this machine's registry row and not the bytes it was sent.
  let key = null;
  try {
    const pinned = pinnedKeyFor(ctx.keyFor, originOfRecord);
    key = pinned ? memberKeyObject(pinned) : null;
  } catch (error) {
    // REPORT: a registry row that throws is a missing pin, never a thrown verification.
    console.error('[object-attestation] member key read failed:', (error && error.message) || error);
    key = null;
  }
  if (!key) return { ...failed(REASON.NO_PINNED_KEY), origin: originOfRecord };
  // (6) the bytes are not the origin's (the domain separator is inside `signingBytes`, so a signature
  // made over the same record with the LAN-proof domain fails here too).
  let ok = false;
  try {
    ok = crypto.verify(null, signingBytes(record), key, Buffer.from(sig, 'base64'));
  } catch (error) {
    // REPORT: an unparsable signature is a bad signature, never a thrown verification.
    console.error('[object-attestation] signature check failed:', (error && error.message) || error);
    ok = false;
  }
  if (!ok) return { ...failed(REASON.BAD_SIGNATURE), origin: originOfRecord };
  // (7) freshness and BINDING: the record signs the ask it was made for, so a stapled record
  // cannot be replayed into another message.
  if (String(record.ask_id === undefined || record.ask_id === null ? '' : record.ask_id) !== askId) {
    return { ...failed(REASON.ASK_MISMATCH), origin: originOfRecord };
  }
  const at = Date.parse(String(record.attested_at === undefined || record.attested_at === null ? '' : record.attested_at));
  const age = Number.isFinite(at) ? now - at : null;
  if (age === null || age > ATTEST_MAX_AGE_MS || age < -MAX_SKEW_MS) {
    return { ...failed(REASON.STALE), origin: originOfRecord };
  }
  const row = rowOf(record);
  // (9) the origin's own signed "I do not hold it" — the ONLY path that may render as "not found".
  if (String(record.status || '') === VERDICT.NOT_FOUND) {
    return { id, verdict: VERDICT.NOT_FOUND, origin: originOfRecord, row };
  }
  return { id, verdict: VERDICT.VERIFIED, origin: originOfRecord, row };
}

/**
 * The cited ids of one text, distinct, in FIRST-SEEN order, capped at REF_NOTES_MAX (5).
 * The peer's words are read for IDS only — nothing else of the text is used.
 * @param {string} text
 * @returns {string[]}
 */
function citedIds(text) {
  const source = String(text === undefined || text === null ? '' : text);
  if (!source) return [];
  const found = [];
  for (const pattern of [RULING_REF_RE, GRANT_REF_RE]) {
    for (const match of source.matchAll(pattern)) found.push({ id: match[0], index: match.index });
  }
  found.sort((a, b) => a.index - b.index);
  const seen = new Set();
  const ids = [];
  for (const { id } of found) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (ids.length >= REF_NOTES_MAX) break;
    ids.push(id);
  }
  return ids;
}

/**
 * The switch: `CTM_REF_ATTEST !== '0'` — ON in source, OFF only for the literal '0'. Read at CALL
 * time (never memoized), and behind this alias exactly as lib/program/events.js#rulingsQuietLanes is,
 * so tools/flag-lint.js keeps raw `process.env.CTM_*` reads out of this file.
 */
function refAttestEnabled(env) {
  const source = env && typeof env === 'object' ? env : process.env;
  return String(source.CTM_REF_ATTEST ?? '') !== '0';
}

/** This machine's own instance id, through the injected reader — '' when there is none yet. */
function selfIdOf(deps) {
  try {
    if (typeof deps.selfInstanceId === 'function') return String(deps.selfInstanceId() || '');
    return String(deps.selfInstanceId || '');
  } catch {
    return ''; // expected: identity is not ready pre-DB-open — the record's origin is then empty
  }
}

/** The machine that HOMES the caller's program claim, or '' — lib/program/membership.js#claimContextFor. */
function homeOf(deps, callerSessionId) {
  if (typeof deps.claimHomeFor !== 'function' || !callerSessionId) return '';
  try {
    return String(deps.claimHomeFor(String(callerSessionId)) || '');
  } catch (error) {
    // REPORT: an unreadable claim means "no home to ask" — the (d) marker, never a failed send.
    console.error('[object-attestation] claim home read failed:', (error && error.message) || error);
    return '';
  }
}

/**
 * The `ref_attestations` array for one message text — the stapled, origin-signed records for
 * every id the text cites (≤5, first-seen order).
 *
 *   (a) held locally            → sign here.
 *   (b) not held, caller's program homed on another machine → ONE `object.attest` op to that home
 *       (ATTEST_DEADLINE_MS), passing the HOME-signed record through.
 *   (c) home refused/unreachable → marker `{id, status:'unreachable', origin: home}`.
 *   (d) otherwise                → marker `{id, status:'unheld', origin: self}`.
 *
 * Returns [] when the flag is off or the text cites nothing, so a caller can pass the result straight
 * into `ask.deliver` / `ask.settle` args (the field is then omitted — the byte-identical envelope).
 *
 * @param {string} text the peer-written text (a question, an answer)
 * @param {{askId?:string, purpose?:string, callerSessionId?:string}} info
 * @param {{readers?:object, programLabel?:Function, selfInstanceId?:Function|string, identity?:object,
 *   claimHomeFor?:Function, sendToMachine?:Function, now?:number|Function, env?:object}} deps
 * @returns {Promise<Array<{record:object,sig:string}|{id:string,status:string,origin:string}>>}
 */
async function collectAttestations(text, info = {}, deps = {}) {
  try {
    if (!refAttestEnabled(deps.env)) return [];
    const ids = citedIds(text);
    if (!ids.length) return [];
    const askId = String(info.askId === undefined || info.askId === null ? '' : info.askId);
    const purpose = String(info.purpose === undefined || info.purpose === null ? '' : info.purpose);
    const self = selfIdOf(deps);
    // `attested_at` is the moment of THIS attempt, so a retry restamps and never replays. The
    // injected clock is read here (a producer shaped like lib/program/events-wiring.js#startProgramEvents
    // hands over `() => Date.now()`; lib/object-attestation.js#storeReaders reads the same seam) and
    // frozen into the number buildRecord's contract wants.
    const at = typeof deps.now === 'function' ? Number(deps.now()) : Number(deps.now);
    const build = (id) => buildRecord(id, {
      readers: deps.readers,
      programLabel: deps.programLabel,
      selfInstanceId: self,
      askId,
      purpose,
      now: Number.isFinite(at) ? at : undefined,
    });
    const stapled = new Map();
    const missing = [];
    for (const id of ids) {
      const record = build(id);
      if (!record) continue; // neither shape: no entry at all (the far side reads `no_record`)
      if (record.status === VERDICT.NOT_FOUND) { missing.push(id); continue; }
      const signed = signRecord(record, { identity: deps.identity });
      if (signed) stapled.set(id, signed);
    }
    // (b)/(c): ONE read-only op for everything this machine does not hold. The caller's program claim
    // names the home; a refusal is a marker, and the marker is what renders the "could not verify".
    const home = homeOf(deps, info.callerSessionId);
    const fetched = new Map();
    const markers = new Map();
    if (missing.length && home && home !== self && typeof deps.sendToMachine === 'function') {
      let answer = null;
      try {
        answer = await deps.sendToMachine({
          machineInstanceId: home,
          callerSessionId: String(info.callerSessionId || ''),
          op: 'object.attest',
          args: { ids: missing.slice(), ask_id: askId, purpose },
          deadlineMs: ATTEST_DEADLINE_MS,
        });
      } catch (error) {
        // REPORT: the transport is documented never to reject; a reject is still a named refusal here.
        console.error('[object-attestation] home fetch failed:', (error && error.message) || error);
        answer = null;
      }
      const list = answer && answer.ok === true && answer.result && Array.isArray(answer.result.attestations)
        ? answer.result.attestations
        : [];
      for (const entry of list) {
        const id = String((entry && entry.record && entry.record.id) || '');
        if (id && entry && entry.record) fetched.set(id, { record: entry.record, sig: String(entry.sig || '') });
      }
      for (const id of missing) {
        if (!fetched.has(id)) markers.set(id, { id, status: 'unreachable', origin: home });
      }
    } else {
      for (const id of missing) markers.set(id, { id, status: 'unheld', origin: self });
    }
    const out = [];
    for (const id of ids) {
      if (stapled.has(id)) out.push(stapled.get(id));
      else if (fetched.has(id)) out.push(fetched.get(id));
      else if (markers.has(id)) out.push(markers.get(id));
    }
    return out;
  } catch (error) {
    // REPORT: collectAttestations is an ADDITION to a delivery — a fault here costs the footnotes, never the ask.
    console.error('[object-attestation] collect failed:', (error && error.message) || error);
    return [];
  }
}

/**
 * This machine's own store readers, built over the handle (and owner mutation) the caller
 * already holds — the same `readRuling` / `readGrant` surfaces lib/program/rulings.js and
 * lib/program/grants.js expose, so an attestation reads exactly the row a local footnote would.
 * A missing handle/mutation answers null readers (buildRecord then says `not_found`).
 */
function storeReaders({ db, store, now } = {}) {
  const handle = typeof db === 'function' ? db : () => db;
  const { createRulings } = require('./program/rulings');
  const { createGrants } = require('./program/grants');
  const { getProgramLabel } = require('./program/store-read');
  const mutate = typeof store === 'function' ? store : null;
  let rulings = null;
  let grants = null;
  try {
    rulings = createRulings({ store: mutate, db: handle, now });
  } catch {
    rulings = null; // expected: no owner mutation wired -> no local ruling reader
  }
  try {
    grants = createGrants({ store: mutate, db: handle, now });
  } catch {
    grants = null; // expected: same, for grants
  }
  return {
    readRuling: rulings ? (id) => rulings.readRuling(id) : null,
    readGrant: grants ? (id) => grants.readGrant(id) : null,
    programLabel: (scope) => {
      try {
        return getProgramLabel(handle(), scope);
      } catch {
        return null; // expected: no programs table -> the raw scope id is still re-checkable
      }
    },
  };
}

module.exports = {
  ATTEST_DOMAIN,
  ATTEST_MAX_AGE_MS,
  ATTEST_TEXT_MAX,
  ATTEST_DEADLINE_MS,
  VERDICT,
  REASON,
  KINDS,
  canonicalJson,
  signingBytes,
  buildRecord,
  signRecord,
  verifyEntry,
  collectAttestations,
  citedIds,
  storeReaders,
  refAttestEnabled,
};
