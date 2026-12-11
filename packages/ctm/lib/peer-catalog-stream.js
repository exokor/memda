'use strict';

// The PROVIDER-side peer catalog
// projection.
//
// The hub's session list is a DEMAND projection — this host's live rows UNION every registered box's
// rows (lib/remote-machine-catalog.js `mergeSessionRows`). A browser wants exactly that union, and
// keeps getting it byte for byte. A PEER (another CTM box reading/cataloging this one) must NOT: a
// received third-party row re-exported on every edge is how whole-fleet catalogs cross every link,
// which is the quadratic blow-up this module forbids. So a peer
// catalog stream carries THIS provider's owner-local rows only, filtered BEFORE any serialization —
// never receiver-side, where the bytes have already been paid for.
//
// This module is pure DI: no timers, no I/O, no module state. Production wiring is
// server/init/12.js; the two serializer instances stay there.
// The one predicate that decides whether a socket wants the list at all is the lib's own
// (`wantsSessionList`), never restated here: a viewer peer opts out of the catalog fan-out.
const { wantsSessionList } = require('./tunnel-ws-compression');
// The PRIVATE raw-owner evidence sidecar (lib/catalog-owner-evidence.js). It is the ONLY thing that
// can tell "the raw owner was blank and the DISPLAY projection defaulted it to local" apart from "the
// raw owner really is this host" — requires missing owner data to read as unavailable/partial,
// never be relabelled local just because the browser projection did.
const { catalogOwnerEvidence: defaultCatalogOwnerEvidence } = require('./catalog-owner-evidence');
// A CTM instance id, strictly: no internal whitespace (a padded or space-bearing value must REFUSE
// rather than be trimmed into a different identity) and bounded. The same shape lib/population-runtime.js
// uses for the ids it admits.
const ID_RE = /^\S{1,160}$/;
// CURRENT-owner aliases only, first non-empty wins (the ingest fence field list). `executionHost*`
// is deliberately ABSENT: an execution host is not proof of CURRENT ownership — when the row carries no
// current-owner alias the CACHED ownership projection decides, and a blank owner is never assumed local.
const OWNER_FIELDS = Object.freeze([
  'currentOwnerInstanceId', 'current_owner_instance_id',
  'ownerInstanceId', 'owner_instance_id',
]);
// The epoch is an opaque bounded token: `[a-z0-9-]{1,32}`, exactly the shape
// lib/tunnel-ws-compression.js already documents for peer capability tokens.
const EPOCH_RE = /^[a-z0-9-]{1,32}$/;
const EPOCH_BYTES = 8;

/**
 * `{ present, value }`: the row's CURRENT-owner pointer, first non-empty alias wins. `present` with an
 * empty `value` means the alias exists but is NOT a strict id — the caller refuses the row (it is never
 * trimmed or sliced into some other identity). A throwing getter refuses too.
 */
function _rowOwner(row) {
  for (const field of OWNER_FIELDS) {
    let raw;
    try { raw = row[field]; } catch { return { present: true, value: '' }; }
    // BLANK (absent/null/empty) is not an owner claim at all — only then does the caller fall through
    // to its other sources. A PRESENT value of the wrong shape is a malformed claim and REFUSES: it is
    // never silently re-read as absent and never normalised into some other identity.
    if (raw === undefined || raw === null || raw === '') continue;
    if (typeof raw !== 'string' || !ID_RE.test(raw)) return { present: true, value: '' };
    return { present: true, value: raw };
  }
  return { present: false, value: '' };
}

function _rowId(row) {
  try {
    const raw = row.id || row.sessionId;
    return typeof raw === 'string' && ID_RE.test(raw) ? raw : '';
  } catch {
    /* expected: a throwing id getter withholds the row rather than crashing the fan-out */
    return '';
  }
}

function _randomEpoch() {
  return require('node:crypto').randomBytes(EPOCH_BYTES).toString('hex');
}

/**
 * @param {object} deps
 * @param {() => ({instanceId?: string}|null)} deps.getInstanceIdentity  production:
 *   `() => S._instanceIdentityAccess.getInstanceIdentity({ required: false })`
 * @param {(candidate: string, current: string) => boolean} deps.isSameOwnerLineage  production:
 *   `pdbOwner._isSameOwnerLineageSnapshot`
 * @param {(sessionId: string) => object|null} deps.getOwnershipProjection  production:
 *   `(id) => apiInstance._sessionOwnershipProjection(id)` — it warms asynchronously on a miss
 * @param {(projection: object) => ({ownerInstanceId: string|null}|null)} [deps.getCatalogOwnerEvidence]
 *   production: `catalogOwnerEvidence.catalogOwnerEvidence`; `null` = untracked, `{ownerInstanceId:null}`
 *   = a KNOWN lack of export proof (withhold)
 * @param {(sessionId: string) => (string|null)} [deps.getLiveOwnerProof]  the provider's STICKY live
 *   owner proof for a session it still holds: consulted only for a row that would otherwise be
 *   `unproven`, and only once identity is known and the row has an id. Absent dep = today's behaviour
 * @param {() => string} [deps.randomToken]  test seam for the process-random epoch
 * @param {(info: {withheld: number, kept: number, foreign: number, unproven: number, rescued: number,
 *   reasons: {noIdentity: number, nullEvidence: number, noProof: number}}) => void}
 *   [deps.onWithheld]  counts only — never a row, an id or an error text; a thrower is accounted in
 *   `getStats().onWithheldFailures` and never breaks the fan-out
 */
function createPeerCatalogStream(deps = {}) {
  const { getInstanceIdentity, isSameOwnerLineage, getOwnershipProjection, randomToken, onWithheld } = deps;
  const getCatalogOwnerEvidence = typeof deps.getCatalogOwnerEvidence === 'function'
    ? deps.getCatalogOwnerEvidence : defaultCatalogOwnerEvidence;
  const getLiveOwnerProof = typeof deps.getLiveOwnerProof === 'function' ? deps.getLiveOwnerProof : null;
  for (const [name, fn] of [['getInstanceIdentity', getInstanceIdentity],
    ['isSameOwnerLineage', isSameOwnerLineage], ['getOwnershipProjection', getOwnershipProjection]]) {
    if (typeof fn !== 'function') throw new TypeError('peer-catalog-stream: ' + name + ' must be a function');
  }
  // Generated ONCE per stream, at construction — never per frame, and never derived from the
  // serializer's internal cancellation counter (those are different lifetimes: this one survives a
  // serializer reset, so a client can tell a real catalog restart from a coalesced frame).
  const seeded = typeof randomToken === 'function' ? randomToken() : _randomEpoch();
  const catalogEpoch = EPOCH_RE.test(String(seeded)) ? String(seeded) : _randomEpoch();
  // Counters only, never row content, a row id, a URL or an error's text. `withheld === foreign +
  // unproven` always: `foreign` is a row another owner provably owns (normal in a fleet with
  // mirrors/handoffs), `unproven` is a row this host could not prove it owns at all — the proof gap
  // the hub must not read as a deletion. A diagnostics callback that throws is ACCOUNTED
  // (`onWithheldFailures`) instead of swallowed silently -- and it still never breaks the fan-out: the
  // counts below are the whole diagnostic surface.
  const stats = { withheld: 0, kept: 0, foreign: 0, unproven: 0, rescued: 0, frames: 0, onWithheldFailures: 0 };

  /** This host's current instance id, or '' when identity is unknown/unavailable. */
  function currentOwnerId() {
    try {
      const identity = getInstanceIdentity();
      const raw = identity && identity.instanceId;
      return typeof raw === 'string' && ID_RE.test(raw) ? raw : '';
    } catch {
      /* expected: an unavailable identity must withhold the export, never throw into a broadcast */
      return '';
    }
  }

  /**
   * Fail-CLOSED: a row is exported only when its owner is this host or a lineage-linked
   * re-mint of it. An unknown identity, an unknown owner, or a throwing identity/lineage/projection
   * peer WITHHOLDS the row (the fail-open of the UI chip helper `isLocalOwnerId` is exactly the
   * wrong direction here: exporting a foreign row costs every edge in the fleet).
   */
  function _sameOwner(owner, current) {
    if (!owner) return false;
    if (owner === current) return true;
    try {
      return isSameOwnerLineage(owner, current) === true;
    } catch {
      /* expected: a faulty lineage peer withholds the row (fail-CLOSED) */
      return false;
    }
  }

  // `null` = this object never went through the cache path (untracked); a record whose `ownerInstanceId`
  // is `null` is a KNOWN lack of proof and must be read as withhold, never as fallback. A fault in the
  // evidence lookup fails CLOSED (unknown = no proof).
  function _evidenceFor(projection) {
    if (!projection || typeof projection !== 'object') return null;
    try { return getCatalogOwnerEvidence(projection); } catch { return { ownerInstanceId: null }; }
  }

  /**
   * WHY a row is (or is not) exportable, in one place. `local` is the export decision — exactly
   * `isOwnerLocalRow`'s old answer, unchanged and fail-CLOSED. A WITHHELD row splits in two:
   *   * `foreign`  — a source that DOES name an owner (row ownership evidence, a strict raw alias, or
   *     the DI projection's evidence/alias) names a NON-EMPTY id that is not this host (nor a
   *     lineage-linked re-mint of it). The row is provably someone else's, never fleet metadata.
   *   * `unproven` — every other withhold: no current owner id, no evidence, a null/empty/malformed
   *     owner, a throwing lookup, a non-object row, or no id to look one up by. This is the PROOF GAP
   *     the hub must never read as "this session is gone". Its `reason` names which source was
   *     missing: `noIdentity` (this host has no identity), `nullEvidence` (a source was consulted and
   *     defined no usable owner), `noProof` (no source named one at all).
   *
   * A row that would be `unproven` is offered the provider's STICKY live proof, once identity is
   * known and the row has an id. The sticky proof is consulted LAST (only after the cached projection
   * and the strict aliases have been read) and never when identity is unknown — an unknown identity
   * still withholds everything. A proof that resolves the row is counted as `rescued`.
   *
   * `isOwnerLocalRow(row)` stays exported and is `_classifyRow(row) === 'local'`.
   */
  function _classify(row) {
    const current = currentOwnerId();
    if (!current) return { kind: 'unproven', reason: 'noIdentity' };
    if (!row || typeof row !== 'object') return { kind: 'unproven', reason: 'noProof' };
    // 1) The row's own tracked ownership projection. Evidence FIRST: a tracked record with a null owner
    // WITHHOLDS the row regardless of the normalized (display-defaulted) aliases the projection carries.
    let ownership;
    try { ownership = row.ownership; } catch { return _rescue(row, current); }
    if (ownership !== undefined && ownership !== null) {
      const evidence = _evidenceFor(ownership);
      if (evidence) return _classifyOwner(evidence.ownerInstanceId, current);
      // No record for that exact object (a caller-provided row): the strict raw aliases below decide.
    }
    // 2) Strict raw current-owner aliases ON THE ROW.
    const ownerField = _rowOwner(row);
    if (ownerField.present) return _classifyOwner(ownerField.value, current);
    // 3) The DI ownership lookup — consulted AFTER its own evidence, and before its normalized aliases.
    const id = _rowId(row);
    if (!id) return { kind: 'unproven', reason: 'noProof' };
    let projection;
    try { projection = getOwnershipProjection(id); } catch { return _rescue(id, current); }
    if (!projection || typeof projection !== 'object') return _rescue(id, current);
    const projectionEvidence = _evidenceFor(projection);
    if (projectionEvidence) return _classifyOwner(projectionEvidence.ownerInstanceId, current);
    const projectionOwner = _rowOwner(projection);
    return projectionOwner.present ? _classifyOwner(projectionOwner.value, current) : _rescue(id, current);
  }

  function _classifyRow(row) {
    return _classify(row).kind;
  }

  /** A NAMED owner: local, or a non-empty foreign id. Anything unnamed (null/empty) is `unproven`. */
  function _classifyOwner(owner, current) {
    if (_sameOwner(owner, current)) return { kind: 'local' };
    return typeof owner === 'string' && owner.length > 0
      ? { kind: 'foreign' }
      : { kind: 'unproven', reason: 'nullEvidence' };
  }

  /**
   * The last resort for a row that would be `unproven`: the sticky live proof, looked up by id. It is
   * only reached once identity is known and the row has an id (callers hand over the id, or a row
   * whose `_rowId` is read safely). A missing dep, a missing id, a throwing or blank proof all leave
   * the row `unproven`; a proof that names an owner counts as `rescued`.
   */
  function _rescue(rowOrId, current) {
    const id = typeof rowOrId === 'string' ? rowOrId : _rowId(rowOrId);
    if (!id || !getLiveOwnerProof) return { kind: 'unproven', reason: 'noProof' };
    let proof;
    try { proof = getLiveOwnerProof(id); } catch { proof = null; }
    if (typeof proof !== 'string' || proof.length === 0) return { kind: 'unproven', reason: 'noProof' };
    stats.rescued += 1;
    return _classifyOwner(proof, current);
  }

  function isOwnerLocalRow(row) {
    return _classifyRow(row) === 'local';
  }

  /**
   * The owner-local subset of `rows`, in order, with the classification of what was withheld (counts
   * only — never row content, never an id of a withheld row: a foreign row's identity is itself fleet
   * metadata). `withheld === foreign + unproven`; `reasons` splits the `unproven` count;
   * `rescued` counts the rows the sticky live proof pulled back out of `unproven`.
   */
  function ownerLocalRows(rows) {
    const kept = [];
    let withheld = 0;
    let foreign = 0;
    let unproven = 0;
    const reasons = { noIdentity: 0, nullEvidence: 0, noProof: 0 };
    const rescuedBefore = stats.rescued;
    for (const row of Array.isArray(rows) ? rows : []) {
      const { kind, reason } = _classify(row);
      if (kind === 'local') { kept.push(row); continue; }
      withheld += 1;
      if (kind === 'foreign') { foreign += 1; continue; }
      unproven += 1;
      if (reason) reasons[reason] += 1;
    }
    const rescued = stats.rescued - rescuedBefore;
    stats.frames += 1;
    stats.kept += kept.length;
    stats.withheld += withheld;
    stats.foreign += foreign;
    stats.unproven += unproven;
    if (withheld > 0 && typeof onWithheld === 'function') {
      try { onWithheld({ withheld, kept: kept.length, foreign, unproven, rescued, reasons }); }
      catch { stats.onWithheldFailures += 1; }
    }
    return { rows: kept, withheld, foreign, unproven, rescued, reasons };
  }

  /**
   * Is this socket a PEER link at all? The advisory `x-ctm-peer-link` header (never an
   * auth input) is one signal; a socket authenticated as a peer (`ws.auth.peerInstanceId`, minted by
   * lib/auth-context.js) is the other, so an untagged but authenticated peer is never mistaken for a
   * browser and handed the merged fleet rows. No permission is read, granted or changed here.
   */
  function isPeer(ws) {
    if (!ws) return false;
    if (ws.peerLink === 'control' || ws.peerLink === 'viewer') return true;
    const auth = ws.auth;
    if (!auth || typeof auth !== 'object') return false;
    // A non-empty trusted peer id is enough here: the shape only decides how much data this socket
    // gets, never whether it is authenticated, so a malformed value costs only its own sender.
    const id = typeof auth.peerInstanceId === 'string' ? auth.peerInstanceId : auth.peer_instance_id;
    return typeof id === 'string' && id.length > 0;
  }

  /** A peer that wants the sessions list: a control peer (or an untagged authenticated peer). */
  function isPeerCatalogClient(ws) {
    return isPeer(ws) && wantsSessionList(ws);
  }

  /**
   * The two envelope fields that identify a peer catalog stream — present on BOTH the full
   * payload and every delta, so a consumer can accept a full frame from a new epoch and reject a
   * delta that belongs to one it never held. `null` when identity is unknown: nothing is exported.
   */
  function envelopeFields() {
    const owner = currentOwnerId();
    if (!owner) return null;
    return { catalogOwnerInstanceId: owner, catalogEpoch };
  }

  return {
    isPeer,
    isPeerCatalogClient,
    isOwnerLocalRow,
    ownerLocalRows,
    envelopeFields,
    currentOwnerId,
    catalogEpoch,
    getStats: () => ({ ...stats }),
  };
}

/**
 * The ONE `[peer-catalog] full …` line, rendered
 * from the serializer's per-full-frame report (lib/broadcast-serialize.js, `onPeerCatalogFull`).
 *
 * Fields only — never a row, an id or an error text.
 *   * `bytes`    — the encoded full-frame size (UTF-8 bytes), the number a liveness check watches fall.
 *   * `rows`     — how many rows that frame carried.
 *   * `deferred` — how many already-pending full frames this newer one REPLACED on its sockets
 *                  ("latest wins"): 0 with a stable `bytes` is the healthy shape, a climbing value
 *                  while `bytes` stays multi-MiB is the reconnect loop this module removes.
 *
 * Pure and total: a missing/NaN field renders as 0, so a broken caller can never emit `undefined`.
 *
 * @param {{bytes?: number, rows?: number, deferred?: number}} [info]
 * @returns {string}
 */
function formatPeerCatalogFullLine(info) {
  const bytes = Math.max(0, Math.trunc(Number(info && info.bytes) || 0));
  const rows = Math.max(0, Math.trunc(Number(info && info.rows) || 0));
  const deferred = Math.max(0, Math.trunc(Number(info && info.deferred) || 0));
  return `[peer-catalog] full bytes=${bytes} rows=${rows} deferred=${deferred}`;
}

/**
 * The box's `onWithheld` sink — one `[peer-catalog] withheld …` line per (unproven,
 * foreign) PAIR CHANGE, at most once per `minIntervalMs`, counts only. A pair change inside the
 * interval is RATE-LIMITED, never forgotten: `lastPair` moves only when a line is actually written,
 * so a change that was suppressed is reported at the next call once the interval has passed.
 *
 * Pure DI: the caller supplies the clock and the line sink (production: `Date.now` and `console.log`
 * at the `createPeerCatalogStream(` call in server/init/12.js). Never logs a row, a session id, an
 * owner instance id or an error's text — the counts are the whole line.
 *
 * @param {object} deps
 * @param {(line: string) => void} deps.log  the line sink; a thrower is the CALLER's to account for
 * @param {() => number} [deps.now]  the clock (test seam); production `Date.now`
 * @param {number} [deps.minIntervalMs]  the floor between two lines (10 s in production)
 * @returns {(info: {withheld: number, kept: number, foreign: number, unproven: number, rescued: number,
 *   reasons: {noIdentity: number, nullEvidence: number, noProof: number}}) => void}
 */
function createWithheldReporter({ log, now = Date.now, minIntervalMs = 10_000 } = {}) {
  if (typeof log !== 'function') throw new TypeError('peer-catalog-stream: log must be a function');
  let lastPair = null;
  let lastAt = 0;
  return function reportWithheld(info) {
    const foreign = Number(info && info.foreign) || 0;
    const unproven = Number(info && info.unproven) || 0;
    const kept = Number(info && info.kept) || 0;
    const rescued = Number(info && info.rescued) || 0;
    const reasons = (info && info.reasons) || {};
    const noIdentity = Number(reasons.noIdentity) || 0;
    const nullEvidence = Number(reasons.nullEvidence) || 0;
    const noProof = Number(reasons.noProof) || 0;
    const pair = unproven + ':' + foreign;
    if (pair === lastPair) return;
    const at = typeof now === 'function' ? now() : Date.now();
    if (typeof at === 'number' && Number.isFinite(at) && at - lastAt < minIntervalMs) return;
    lastPair = pair;
    lastAt = typeof at === 'number' && Number.isFinite(at) ? at : Date.now();
    log(`[peer-catalog] withheld unproven=${unproven} foreign=${foreign} kept=${kept} rescued=${rescued}`
      + ` noIdentity=${noIdentity} nullEvidence=${nullEvidence} noProof=${noProof}`);
  };
}

module.exports = { createPeerCatalogStream, createWithheldReporter, formatPeerCatalogFullLine, OWNER_FIELDS, EPOCH_RE };
