'use strict';

// The
// provenance stamp and the ONE writer of ctm_prompt_provenance.
//
// WHAT THIS MODULE IS.
//   * PURE classifiers (mintOriginStamp / honourOriginStamp / localStampColumns / provenanceLabel)
//     that turn the FRESH auth context and the lexical transport into the columns of a provenance row.
//     No request JSON is ever read as authority: the door verdict comes from the shared classifier
//     (lib/prompt-origin-runtime.js#classifyDoor), and an honoured relay stamp is only ever accepted
//     from a MACHINE-principal link (lib/relay-peer-sources.js#isMachinePrincipal).
//   * ONE DB writer (recordPromptProvenance), reached only through the typed db-owner operation
//     'recordPromptProvenance' (lib/db-owner-op-registry.js), so nothing writes this table on the main
//     thread. The DELIVERY call site (lib/root-prompt-flow.js) invokes it fire-and-forget and NEVER
//     lets a writer failure reach the prompt the user already had delivered.
//
// NO PROMPT TEXT. `text_sha256` is the SAME content hash ctm_prompt_origins records
// (packages/shared/agent-memory-source.js#sourceTextSha256); nothing here stores, logs or returns prompt bytes.
//
// ctm_prompt_origins is NOT touched. This is a sibling table that joins the journal on
// (ctm_session_id, text_sha256, submission_id). The claimed_* columns are RECORDED provenance
// only — no authority consumer may read them until an explicit design rule lands; this module exposes them
// through the read route and nothing else.

const crypto = require('node:crypto');
const {
  ACTORS, ORIGIN_SOURCES, isBoundedId, validateActorSource,
} = require('@memda/shared/agent-memory-contract');
const { classifyDoor } = require('./prompt-origin-runtime');
const { isMachinePrincipal } = require('./relay-peer-sources');

const STAMP_VERSION = 1;
// At most 4 instance ids in the hop list; a longer one is refused, never truncated.
const MAX_HOPS = 4;
// retention: rows older than 30 days are pruned, and the table is hard-capped at 200 000 rows
// oldest-first. Both run from the EXISTING housekeeping tick (server/init/06.js's
// `timer:approval-observation-prune` cadence), never a new setInterval.
const PRUNE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
// A ROW count, NOT a model context window: kept in the
// multiplied spelling so it is not mistaken for a window constant. Value is exactly 200000.
const PRUNE_MAX_ROWS = 200 * 1000;
const SURFACE_KINDS = Object.freeze(['web', 'phone', 'tablet']);
// The presence surface a door mints. A terminal client is a desktop surface ('web'); the LABEL
// family is derived from the SAME owner source, so the two can never disagree.
const OWNER_SURFACE_KIND = Object.freeze({ owner_ui: 'web', owner_phone: 'phone', owner_terminal: 'web' });
const OWNER_LABEL_PREFIX = Object.freeze({
  owner_ui: 'owner-web', owner_phone: 'owner-phone', owner_terminal: 'owner-terminal',
});
// 'session' covers the peer door and the two program-application sources named in.
const SESSION_SOURCES = Object.freeze(['session_peer', 'program_lane', 'program_event']);
const DELIVERY_PATHS = Object.freeze([
  'ws-submit', 'ws-input', 'phone-forward', 'queue', 'program-event', 'session-ask', 'runtime-api', 'other',
]);
const PROVENANCE_COLUMNS = Object.freeze([
  'provenance_id', 'ctm_session_id', 'submission_id', 'text_sha256', 'delivered_at_ms', 'delivery_path',
  'local_actor', 'local_source', 'claimed_actor', 'claimed_source', 'surface_kind', 'surface_machine_id',
  'surface_id', 'device_id', 'attested_by', 'attestation', 'hops_json', 'queued', 'label',
]);

function _requireHandle(db) {
  if (!db || typeof db.prepare !== 'function') throw new TypeError('a database handle is required');
  return db;
}

// The two SIGNED-provenance columns (lib/migrations/
// v83-prompt-provenance-signed.js) are added to whatever handle this writer is handed, ONCE per
// handle. The boot ensures catalog already ran the same guarded, idempotent step at boot
// (db/parts/05-migrate-to.js), so in production this is one cached no-op PRAGMA per process; it is
// what keeps a caller whose schema predates the change (a hand-built v81 table, a database that has
// not booted since) recording a COMPLETE row instead of failing on a missing column.
const _signedSchemaReady = new WeakSet();

function _ensureSignedColumns(db) {
  if (_signedSchemaReady.has(db)) return;
  _signedSchemaReady.add(db);
  require('./migrations/v83-prompt-provenance-signed').ensurePromptProvenanceSignedColumns(db);
}

// ── mint (owner door) ────────────────────────────────────────────────────────────────────────────

/**
 * The machine where the OWNER's socket ends mints an origin stamp for a relayed frame. Returns
 * null for every non-owner door — a stamp is only ever minted at an owner door — and null when there
 * is no machine identity to name (a stamp with no surfaceMachine is not a stamp).
 *
 * @returns {{v:number, actor:string, source:string, surfaceKind:string, surfaceMachine:string,
 *            surfaceId:(string|null), hops:string[], deviceId?:string}|null}
 */
function mintOriginStamp({ auth, transportKind, selfInstanceId, surfaceId, deviceId } = {}) {
  let door;
  try {
    door = classifyDoor(transportKind, auth);
  } catch {
    // REPORT: a classifier fault mints nothing — never a guessed owner stamp.
    return null;
  }
  if (!door || door.actor !== 'owner') return null;
  const surfaceKind = OWNER_SURFACE_KIND[door.source];
  if (!surfaceKind) return null;
  if (!isBoundedId(selfInstanceId)) return null;
  const stamp = {
    v: STAMP_VERSION,
    actor: door.actor,
    source: door.source,
    surfaceKind,
    surfaceMachine: selfInstanceId,
    surfaceId: isBoundedId(surfaceId) ? surfaceId : null,
    hops: [selfInstanceId],
  };
  if (isBoundedId(deviceId)) stamp.deviceId = deviceId;
  return Object.freeze(stamp);
}

/**
 * (phone lane): the ONE owner door that is NOT a ws socket. The coordinator authorizes the
 * phone's device token on its own HTTP `/api/remote/messages` door and forwards the already-authorized
 * envelope to the box that owns the session. The stamp this mints therefore names the COORDINATOR as
 * the surface machine, surfaceKind 'phone', with the phone's device id — and it mints ONLY for the
 * exact device-token door (the same source/authenticated/isLoopback triple classifyDoor names as
 * `owner_phone`), never for a request-supplied label.
 *
 * @returns {{v:number, actor:string, source:string, surfaceKind:string, surfaceMachine:string,
 *            surfaceId:(string|null), hops:string[], deviceId?:string}|null}
 */
function mintPhoneForwardStamp({ auth, selfInstanceId, surfaceId, deviceId } = {}) {
  if (!auth || typeof auth !== 'object') return null;
  if (auth.source !== 'device-token' || auth.authenticated !== true || auth.isLoopback !== false) return null;
  if (!isBoundedId(selfInstanceId)) return null;
  const stamp = {
    v: STAMP_VERSION,
    actor: 'owner',
    source: 'owner_phone',
    surfaceKind: 'phone',
    surfaceMachine: selfInstanceId,
    surfaceId: isBoundedId(surfaceId) ? surfaceId : null,
    hops: [selfInstanceId],
  };
  const resolvedDeviceId = isBoundedId(deviceId) ? deviceId : (isBoundedId(auth.deviceId) ? auth.deviceId : null);
  if (resolvedDeviceId) stamp.deviceId = resolvedDeviceId;
  return Object.freeze(stamp);
}

// ── honour (machine-principal link) ──────────────────────────────────────────────────────────────

// Structural validation of a received stamp. Distinguishes a bad hop list ('hops') from every other
// malformed shape ('malformed') so the caller can count them apart.
function _parseStamp(stamp) {
  if (!stamp || typeof stamp !== 'object' || Array.isArray(stamp)) return { ok: false, reason: 'malformed' };
  if (stamp.v !== STAMP_VERSION) return { ok: false, reason: 'malformed' };
  if (stamp.actor !== 'owner') return { ok: false, reason: 'malformed' };
  if (!validateActorSource({ actor: stamp.actor, source: stamp.source }).ok) return { ok: false, reason: 'malformed' };
  if (!SURFACE_KINDS.includes(stamp.surfaceKind)) return { ok: false, reason: 'malformed' };
  if (!isBoundedId(stamp.surfaceMachine)) return { ok: false, reason: 'malformed' };
  const surfaceId = stamp.surfaceId === undefined || stamp.surfaceId === null ? null : stamp.surfaceId;
  if (surfaceId !== null && !isBoundedId(surfaceId)) return { ok: false, reason: 'malformed' };
  const deviceId = stamp.deviceId === undefined || stamp.deviceId === null ? null : stamp.deviceId;
  if (deviceId !== null && !isBoundedId(deviceId)) return { ok: false, reason: 'malformed' };
  const hops = stamp.hops;
  if (!Array.isArray(hops) || hops.length < 1 || hops.length > MAX_HOPS) return { ok: false, reason: 'hops' };
  for (const hop of hops) {
    if (!isBoundedId(hop)) return { ok: false, reason: 'hops' };
  }
  // The mint always names the minting machine first (mintOriginStamp hops:[self]); a list that does
  // not is not a shape this codec produced.
  if (hops[0] !== stamp.surfaceMachine) return { ok: false, reason: 'hops' };
  return {
    ok: true,
    stamp: {
      actor: stamp.actor, source: stamp.source, surfaceKind: stamp.surfaceKind,
      surfaceMachine: stamp.surfaceMachine, surfaceId, deviceId, hops: hops.slice(),
    },
  };
}

/**
 * A stamp counts ONLY from a machine-principal link (isMachinePrincipal(auth) — the three pool
 * credential sources). It then records attested_by = auth.peerInstanceId (the LINK, never the body).
 * 'direct' when the stamp travelled exactly one hop and that hop is the link peer; 'relayed'
 * otherwise. Any other socket discards the stamp ('not_machine_principal') and a malformed/oversized
 * one is refused rather than partly trusted.
 *
 * @returns {{claimed_actor:string, claimed_source:string, surface_kind:string,
 *            surface_machine_id:string, surface_id:(string|null), device_id:(string|null),
 *            attested_by:(string|null), attestation:'direct'|'relayed', hops_json:string}
 *          | {ignored:'not_machine_principal'|'malformed'|'hops'}}
 */
function honourOriginStamp({ stamp, auth, selfInstanceId } = {}) {
  // selfInstanceId is accepted for signature parity with mint/localStampColumns; the LINK identity
  // that decides attestation is auth.peerInstanceId (the receiver), never this machine's own id.
  void selfInstanceId;
  if (!isMachinePrincipal(auth, { purpose: 'machine' })) return { ignored: 'not_machine_principal' };
  const parsed = _parseStamp(stamp);
  if (!parsed.ok) return { ignored: parsed.reason };
  const s = parsed.stamp;
  const peerInstanceId = isBoundedId(auth?.peerInstanceId) ? auth.peerInstanceId : null;
  const direct = s.hops.length === 1 && peerInstanceId !== null && s.surfaceMachine === peerInstanceId;
  return {
    claimed_actor: s.actor,
    claimed_source: s.source,
    surface_kind: s.surfaceKind,
    surface_machine_id: s.surfaceMachine,
    surface_id: s.surfaceId,
    device_id: s.deviceId,
    attested_by: peerInstanceId,
    attestation: direct ? 'direct' : 'relayed',
    hops_json: JSON.stringify(s.hops),
  };
}

// ── local door columns ──────────────────────────────────────────────────────────────────────────

/**
 * The columns for THIS machine's own door verdict. An owner door is attestation 'local' with the
 * surface machine named as self (attested_by = self instance id); every other door is attestation
 * 'none' with the surface columns NULL.
 */
function localStampColumns({ auth, transportKind, selfInstanceId, surfaceId, transportMetadata } = {}) {
  let door;
  try {
    door = classifyDoor(transportKind, auth);
  } catch {
    door = null;
  }
  if (!door || door.actor !== 'owner') {
    return Object.freeze({
      claimed_actor: null,
      claimed_source: null,
      surface_kind: null,
      surface_machine_id: null,
      surface_id: null,
      device_id: null,
      attested_by: null,
      attestation: 'none',
      hops_json: null,
    });
  }
  const deviceId = isBoundedId(transportMetadata?.device_id)
    ? transportMetadata.device_id
    : (isBoundedId(auth?.deviceId) ? auth.deviceId : null);
  const self = isBoundedId(selfInstanceId) ? selfInstanceId : null;
  return Object.freeze({
    claimed_actor: null,
    claimed_source: null,
    surface_kind: OWNER_SURFACE_KIND[door.source],
    surface_machine_id: self,
    surface_id: isBoundedId(surfaceId) ? surfaceId : null,
    device_id: deviceId,
    attested_by: self,
    attestation: 'local',
    hops_json: null,
  });
}

// ── Label ────────────────────────────────────────────────────────────────────────────────────

// The (actor, source, machine) a row's label is read from: the honoured claim when the row carries
// one (attestation direct|relayed, or the DERIVED 'signed' the read path reports for a verified
// chain), else the local door verdict.
function _labelFields(row) {
  const claimed = row.attestation === 'direct' || row.attestation === 'relayed' || row.attestation === 'signed';
  return {
    actor: claimed ? row.claimed_actor : row.local_actor,
    source: claimed ? row.claimed_source : row.local_source,
    machine: row.surface_machine_id || null,
  };
}

/**
 * vocabulary. owner-* from the honoured claim (direct|relayed) or the local verdict
 * (local); 'session' for the peer door and the program sources; queued=1 WRAPS the inner label
 * e.g. 'queue(owner-web@laptop-a)'; any other application source is 'automation'; anything unproved is
 * 'unknown'.
 */
function provenanceLabel(row) {
  if (!row || typeof row !== 'object') return 'unknown';
  const { actor, source, machine } = _labelFields(row);
  let label;
  if (actor === 'owner' && OWNER_LABEL_PREFIX[source]) {
    label = `${OWNER_LABEL_PREFIX[source]}@${machine || 'unknown'}`;
  } else if (SESSION_SOURCES.includes(source)) {
    label = 'session';
  } else if (actor === 'unknown' || source === 'unknown') {
    label = 'unknown';
  } else {
    label = 'automation';
  }
  return row.queued === 1 || row.queued === true ? `queue(${label})` : label;
}

// ── row construction + the ONE writer ───────────────────────────────────────────────────────────

/**
 * The full column set for one delivery, computed PURELY from the fresh auth context, the lexical
 * transport and (optionally) an honoured relay stamp. local_* is ALWAYS this machine's classifyDoor
 * verdict; the claimed and surface and attestation columns come from the honoured stamp when one is
 * present, else from localStampColumns (owner door -> 'local', any other door -> 'none').
 */
function buildProvenanceRow(payload = {}) {
  const { auth, transportKind, stamp, selfInstanceId } = payload;
  let door = null;
  try {
    door = classifyDoor(transportKind, auth);
  } catch {
    door = null;
  }
  const localActor = door && ACTORS.includes(door.actor) ? door.actor : 'unknown';
  const localSource = door && ORIGIN_SOURCES.includes(door.source) ? door.source : 'unknown';

  let cols = localStampColumns({
    auth,
    transportKind,
    selfInstanceId,
    surfaceId: payload.surfaceId,
    transportMetadata: { device_id: payload.deviceId },
  });
  if (stamp !== null && stamp !== undefined) {
    const honoured = honourOriginStamp({ stamp, auth, selfInstanceId });
    if (!honoured.ignored) cols = honoured;
  }

  const row = {
    provenance_id: crypto.randomUUID(),
    ctm_session_id: isBoundedId(payload.ctmSessionId) ? payload.ctmSessionId : null,
    submission_id: isBoundedId(payload.submissionId) ? payload.submissionId : null,
    text_sha256: isBoundedId(payload.textSha256) ? payload.textSha256 : null,
    delivered_at_ms: Number.isSafeInteger(payload.deliveredAtMs) ? payload.deliveredAtMs : Date.now(),
    delivery_path: DELIVERY_PATHS.includes(payload.deliveryPath) ? payload.deliveryPath : 'other',
    local_actor: localActor,
    local_source: localSource,
    claimed_actor: cols.claimed_actor,
    claimed_source: cols.claimed_source,
    surface_kind: cols.surface_kind,
    surface_machine_id: cols.surface_machine_id,
    surface_id: cols.surface_id,
    device_id: cols.device_id,
    attested_by: cols.attested_by,
    attestation: cols.attestation,
    hops_json: cols.hops_json,
    queued: payload.queued === true || payload.queued === 1 ? 1 : 0,
    // The SIGNED-provenance record. `chain_verified` is 1 only when the receiver's
    // verifyOriginChain returned ok; the stored `attestation` above stays today's local/direct/relayed
    // either way (v81's CHECK does not admit 'signed' — the read path DERIVES it from this column).
    // `verify_code` carries the failure reason for the record-only debug trail, and is NULL on success.
    chain_verified: payload.chainVerified === 1 || payload.chainVerified === true ? 1 : 0,
    verify_code: null,
  };
  if (row.chain_verified === 0 && typeof payload.verifyCode === 'string' && payload.verifyCode) {
    row.verify_code = payload.verifyCode;
  }
  row.label = provenanceLabel(row);
  return row;
}

/**
 * The ONLY writer of ctm_prompt_provenance. Runs on the CORE owner handle (db-owner worker), reached
 * through the typed operation 'recordPromptProvenance'; the DELIVERY call site must never let a
 * failure here reach the prompt — lib/root-prompt-flow.js reports a fixed reason instead.
 *
 * @returns {{provenance_id:string, label:string}}
 */
function recordPromptProvenance(db, payload = {}) {
  _requireHandle(db);
  _ensureSignedColumns(db);
  const row = buildProvenanceRow(payload);
  db.prepare(`
    INSERT INTO ctm_prompt_provenance (
      provenance_id, ctm_session_id, submission_id, text_sha256, delivered_at_ms, delivery_path,
      local_actor, local_source, claimed_actor, claimed_source, surface_kind, surface_machine_id,
      surface_id, device_id, attested_by, attestation, hops_json, queued, label,
      chain_verified, verify_code
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.provenance_id, row.ctm_session_id, row.submission_id, row.text_sha256, row.delivered_at_ms,
    row.delivery_path, row.local_actor, row.local_source, row.claimed_actor, row.claimed_source,
    row.surface_kind, row.surface_machine_id, row.surface_id, row.device_id, row.attested_by,
    row.attestation, row.hops_json, row.queued, row.label,
    row.chain_verified, row.verify_code,
  );
  return { provenance_id: row.provenance_id, label: row.label };
}

// The bounded read half the /api/prompt-provenance/:sessionId route serves: newest first, one page.
// A column allowlist (never SELECT *) keeps the wire shape stable as the table grows.
//
// `chain_verified` is read ALONGSIDE the allowlist but is NOT part of it — the row the
// caller sees reports the DERIVED `attestation:'signed'` when the signature chain verified, and the
// stored column (local/direct/relayed/none) is left untouched. The derived value is what the read
// surfaces and `provenanceLabel` consume; `chain_verified` itself never leaves this function.
function readProvenanceRows(db, { sessionId, limit } = {}) {
  _requireHandle(db);
  if (!isBoundedId(sessionId)) return [];
  const bounded = Number.isSafeInteger(limit) ? Math.min(Math.max(limit, 1), 200) : 50;
  const rows = db.prepare(`
    SELECT ${PROVENANCE_COLUMNS.join(', ')}, chain_verified
      FROM ctm_prompt_provenance
     WHERE ctm_session_id = ?
     ORDER BY delivered_at_ms DESC, rowid DESC
     LIMIT ?
  `).all(sessionId, bounded);
  return rows.map((row) => {
    const derived = row.chain_verified === 1 ? 'signed' : row.attestation;
    const out = { ...row, attestation: derived };
    delete out.chain_verified;
    return out;
  });
}

// ── the signed-chain AUTHORITY read ──────────────────────────────────────────────────────

// The columns the authority predicate reads. This is the ONE place the claimed_* columns are
// SELECTED for an authority consumer (the single exception); the pair
// is named here (an allowed file) and never re-spelled in lib/owner-evidence-rows.js's SQL — that
// module calls THIS reader (the "never a second SQL copy elsewhere" rule).
const AUTHORITY_COLUMNS = Object.freeze([
  'ctm_session_id', 'submission_id', 'text_sha256', 'delivered_at_ms',
  'claimed_actor', 'attested_by', 'hops_json', 'chain_verified',
]);

/**
 * The
 * narrow read the SINGLE signed-chain authority consumer uses. It returns the raw columns the predicate
 * needs — `chain_verified` (the verify verdict) plus the claimed/attested/hop columns — for one session,
 * newest first, one page. `readProvenanceRows` (the read ROUTE's own reader) DELIBERATELY drops
 * `chain_verified` and derives `attestation:'signed'`; an authority consumer needs the raw verdict and
 * must not widen that route's wire shape, so it reads here instead.
 *
 * NEVER throws on a missing table/column: a caller's fault is the reader's caller's to contain (the
 * authority consumer fails CLOSED on any fault — no authority, never an activation).
 */
function readProvenanceAuthorityRows(db, { sessionId, limit } = {}) {
  _requireHandle(db);
  if (!isBoundedId(sessionId)) return [];
  const bounded = Number.isSafeInteger(limit) ? Math.min(Math.max(limit, 1), 200) : 50;
  return db.prepare(`
    SELECT ${AUTHORITY_COLUMNS.join(', ')}
      FROM ctm_prompt_provenance
     WHERE ctm_session_id = ?
     ORDER BY delivered_at_ms DESC, rowid DESC
     LIMIT ?
  `).all(sessionId, bounded);
}

// ── retention ────────────────────────────────────────────────────────────────────────────

/**
 * retention for ctm_prompt_provenance: delete rows older than `maxAgeMs`, then cap the table at
 * `maxRows` OLDEST FIRST. Runs on the CORE owner handle from the EXISTING housekeeping tick — this
 * function owns no timer. Both bounds clamp to finite, non-negative values with the defaults, so
 * a caller cannot turn a bad argument into an unbounded delete; a non-integer `nowMs` falls back to
 * the wall clock. Idempotent: a second call with the same bounds deletes nothing more.
 *
 * @returns {{expired:number, capped:number}} rows removed by each bound (age first, then cap).
 */
function prunePromptProvenance(db, { nowMs, maxAgeMs, maxRows } = {}) {
  _requireHandle(db);
  const now = Number.isSafeInteger(nowMs) ? nowMs : Date.now();
  const age = Number.isFinite(maxAgeMs) && maxAgeMs >= 0 ? Math.floor(maxAgeMs) : PRUNE_MAX_AGE_MS;
  const cap = Number.isFinite(maxRows) && maxRows >= 0 ? Math.floor(maxRows) : PRUNE_MAX_ROWS;
  const expired = db.prepare('DELETE FROM ctm_prompt_provenance WHERE delivered_at_ms < ?')
    .run(now - age).changes;
  const total = db.prepare('SELECT COUNT(*) AS n FROM ctm_prompt_provenance').get().n;
  const excess = Math.max(0, Number(total || 0) - cap);
  const capped = excess === 0 ? 0 : db.prepare(`
    DELETE FROM ctm_prompt_provenance
     WHERE rowid IN (
       SELECT rowid FROM ctm_prompt_provenance
        ORDER BY delivered_at_ms ASC, rowid ASC
        LIMIT ?
     )
  `).run(excess).changes;
  return { expired, capped };
}

module.exports = {
  STAMP_VERSION,
  MAX_HOPS,
  SURFACE_KINDS,
  DELIVERY_PATHS,
  PROVENANCE_COLUMNS,
  AUTHORITY_COLUMNS,
  PRUNE_MAX_AGE_MS,
  PRUNE_MAX_ROWS,
  mintOriginStamp,
  mintPhoneForwardStamp,
  honourOriginStamp,
  localStampColumns,
  provenanceLabel,
  buildProvenanceRow,
  recordPromptProvenance,
  readProvenanceRows,
  readProvenanceAuthorityRows,
  prunePromptProvenance,
};
