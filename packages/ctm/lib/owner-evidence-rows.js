'use strict';

// The ONE owner-evidence READ + row mapping, shared by the two callers that need it:
//
//   * the read-pool worker op `readOwnerEvidence` (workers/read-pool-worker.js), which runs it on its
//     own flip-aware READ-ONLY handle, off the main thread, and
//   * lib/api/session-asks.js#productionOwnerEvidence, the request-side reader, for a caller with no
//     read pool at boot (a unit fixture or a standalone process — the caller then owns the main
//     handle).
//
// WHY OFF THE MAIN THREAD. Every HTTP request runs inside the main-db request zone
// (lib/main-db-census.js#runInRequestZone). On a primary the guard is in `throw` mode
// (`CTM_MAIN_DB_REQUEST_FORBIDDEN`), and lib/main-db-census.js:248-253 FORBIDS
// `runOutsideRequestZone` for data the response depends on — "Offload those to the read pool." The
// owner-words read decides an authorization, so it is exactly such a read: on the request path it
// must come from the pool.
//
// THE SEMANTICS ARE UNCHANGED (the fail-closed contract holds; only the read fault's
// CAUSE moves out of the guard's way):
//   * an unreadable TRANSCRIPT is empty evidence → the attestation answers `quote_not_found`
//     (pending, for the owner's click card);
//   * a MISSING ledger table is an honest `[]` (lib/remote-submission-read-query.js "no such table");
//   * any OTHER ledger fault PROPAGATES → the caller answers `evidence_unavailable` (pending). It is
//     deliberately NOT swallowed: swallowing it would let CTM-typed text pass as the owner's.

const { listReadyPushTargets } = require('./program/report');
const { readRecentConversationItems } = require('./program/transcript-recent');
const { listRemoteSubmissionsReadonly, getSubmissionTextReadonly } = require('./remote-relay-store');
const { classifyUserProvenance } = require('@memda/shared/conversation-provenance');
const { projectOwnerAnswerText } = require('@memda/shared/owner-answer-text');
const { sourceTextSha256 } = require('@memda/shared/agent-memory-source');
const { readProvenanceAuthorityRows } = require('./prompt-origin-stamp');
const { boolFlag, provenanceAuthorityEnabled } = require('./env-flags');

// One bounded read per source. 200 is the ledger reader's own cap
// (lib/remote-submission-read-query.js) and generous for a 2 h window on a real EM session.
const OWNER_EVIDENCE_ROW_LIMIT = 200;
// One newest-first, time-bounded read of the EM's transcript (lib/program/transcript-recent.js): the
// 2 h window's most recent 1000 visible items. A busier window answers only its newest 1000, which can
// leave a grant pending (fail closed), never activate one.
const OWNER_EVIDENCE_TRANSCRIPT_LIMIT = 1000;
// The v2 item kinds that ARE a user-role row (lib/conversation-store-v2.js's CHECK vocabulary); every
// other kind is the agent speaking, which can never be the owner's words.
const USER_ITEM_KINDS = new Set(['user_prompt', 'context_note']);

function emptyOwnerEvidence() {
  return { transcriptRows: [], programmaticSubmissions: [], readyTargets: [] };
}

/**
 * The PURE v2-row → evidence-row mapping. A row that predates the v25 provenance stamp is classified
 * here with the same `classifyUserProvenance` every other reader uses.
 *
 * The row is
 * PROVENANCE-CLASSIFIED ON ITS RAW TEXT — a native structured reply is a legitimate human row and must
 * not be relabelled — and then PROJECTED through `projectOwnerAnswerText`. One evidence view is
 * emitted per projected section, carrying the row's OWN row_ref/at/provenance unchanged, so the
 * question the agent wrote can never satisfy an owner-word quote. A malformed/partial/mixed wrapper
 * projects ZERO sections and therefore contributes ZERO views (fail closed, never a raw fallback).
 * Plain rows project exactly one section — byte-identical to today — so no existing caller changes.
 * @param {Array<{kind?:string,text?:string,provenance?:string,createdAtMs?:number,stableKey?:string}>} items
 * @returns {Array<{text:string, at:string|null, provenance:string, row_ref:string|null}>}
 */
function mapTranscriptItems(items) {
  const rows = [];
  for (const item of items || []) {
    if (!USER_ITEM_KINDS.has(String(item && item.kind))) continue;
    const atMs = Number(item && item.createdAtMs);
    const rowText = String((item && item.text) || '');
    const stamped = String((item && item.provenance) || '');
    const at = Number.isFinite(atMs) ? new Date(atMs).toISOString() : null;
    const provenance = stamped || classifyUserProvenance({ provider: 'claude', text: rowText }).provenance;
    const rowRef = item && item.stableKey != null ? String(item.stableKey) : null;
    for (const section of projectOwnerAnswerText(rowText).sections) {
      rows.push({ text: section, at, provenance, row_ref: rowRef });
    }
  }
  return rows;
}

/**
 * The OWNER-DEVICE check. A ledger entry CTM delivered on behalf of a passkey-bound
 * PAIRED DEVICE is the owner typing on their phone, never CTM typing for them — so it must not
 * disqualify the owner's own row. `ctm_device_tokens` is CTM's OWN control-plane table: a device token
 * is held by the phone (only its hash is stored), the runtime bearers and CTM's programmatic writers
 * pass no device id at all, and lib/api/remote-sessions binds the envelope's device_id to the
 * AUTHENTICATED principal (`bindTrustedEnvelope`), so a non-empty device_id that names a claimed,
 * passkey-bound, unrevoked, unexpired row IS the owner's device.
 *
 * One BOUNDED read per distinct id, cached for the call. Any fault — a missing `ctm_device_tokens`
 * table, an unclassified handle, a locked database — is `false`: fail CLOSED (the entry then refuses
 * the owner's row exactly as before) and never throw out of here, and never soften the LEDGER read.
 * @param {object|null} deviceDb the handle that holds ctm_device_tokens
 * @param {number} nowMs the read's own instant, for the expiry comparison
 * @returns {(deviceId:string)=>boolean}
 */
function ownerDeviceChecker(deviceDb, nowMs) {
  const cache = new Map();
  // CTM_AUTH_TEST_WEBAUTHN=1 lets lib/mobile-auth-api.js#finishClaimPasskey bind a passkey from
  // a caller-supplied `testCredential` with no verification, so a loopback caller could mint a claimed,
  // passkey-bound device itself. While that switch is on, no device is the owner's (fail closed).
  const testWebauthn = boolFlag('CTM_AUTH_TEST_WEBAUTHN', false);
  return function isOwnerDevice(deviceId) {
    const id = String(deviceId == null ? '' : deviceId).trim();
    if (!id || testWebauthn) return false;
    if (cache.has(id)) return cache.get(id);
    let ok = false;
    if (deviceDb && typeof deviceDb.prepare === 'function') {
      try {
        const row = deviceDb.prepare(
          'SELECT claimed_at, passkey_bound_at, revoked_at, expires_at FROM ctm_device_tokens WHERE id = ?',
        ).get(id);
        ok = Boolean(row)
          && row.claimed_at !== null && row.claimed_at !== undefined
          && row.passkey_bound_at !== null && row.passkey_bound_at !== undefined
          && (row.revoked_at === null || row.revoked_at === undefined)
          && (row.expires_at === null || row.expires_at === undefined || Number(row.expires_at) > nowMs);
      } catch {
        // expected: no ctm_device_tokens table (or an unreadable one) is never the owner's device —
        // fail closed, and the ledger read's own fault contract is untouched
        ok = false;
      }
    }
    cache.set(id, ok);
    return ok;
  };
}

/**
 * The SIGNED-CHAIN OWNER-AUTHORITY predicate. A prompt an
 * owner typed on another machine and CTM relayed here is the owner's OWN words — the single
 * exception — ONLY when its `ctm_prompt_provenance` row is a fully verified owner chain. This is the
 * ONE authority consumer the allow-list admits, and it is the whole reason this check exists.
 *
 * PURE. The row is matched to the submission by IDENTITY (`ctm_session_id` + `text_sha256` +
 * `submission_id`) — never by proximity — and then the row must satisfy ALL of:
 *   * `chain_verified = 1`      — the receiver's `verifyOriginChain` returned ok (so every hop's
 *                                 signature verified against the PINNED `peer.memberKey`);
 *   * `claimed_actor = 'owner'` — the door the stamp names is the owner's, never `peer`/`application`;
 *   * `attested_by`             — the AUTHENTICATED delivering link's peer (`auth.peerInstanceId`) —
 *                                 equals the LAST element of `hops_json`. `verifyOriginChain` already
 *                                 refuses a missing/odd delivering peer (`chain`), so a verified row
 *                                 always has a signer here; the check is what makes the join explicit.
 * Any other value of any of these, or an unparseable `hops_json`, is NOT authority (fail closed).
 *
 * @param {object} row one `readProvenanceAuthorityRows` row
 * @param {{sessionId:string, textSha256:string, submissionId:string}} submission the ledger entry's identity
 * @returns {boolean}
 */
function provenanceAuthorityRowMatches(row, ctx = {}) {
  return _authorityRowMatches(row, ctx, _lastHopOf(row && row.hops_json));
}

/**
 * The last hop of a row's `hops_json`, or '' when the JSON is absent/unparseable/empty — a hop list
 * this module did not produce is not a signed owner chain (fail closed). Parsed ONCE per row by the
 * checker's `load()` so a session with N ledger entries parses at most N hop lists, not N×M.
 * @param {string|null|undefined} hopsJson
 * @returns {string}
 */
function _lastHopOf(hopsJson) {
  let hops;
  try {
    hops = JSON.parse(String(hopsJson == null ? '' : hopsJson));
  } catch {
    return ''; // expected: an unparseable hop list is not a signed owner chain (fail closed)
  }
  if (!Array.isArray(hops) || hops.length < 1) return '';
  const last = hops[hops.length - 1];
  return last == null ? '' : String(last);
}

/**
 * The predicate body, over an ALREADY-PARSED last hop: the same conjunction
 * `provenanceAuthorityRowMatches` documents, with `hops_json` parsing lifted to the caller.
 * @param {object} row
 * @param {{sessionId:string, textSha256:string, submissionId:string}} ctx
 * @param {string} lastHop the row's last hop (from `_lastHopOf`)
 * @returns {boolean}
 */
function _authorityRowMatches(row, { sessionId, textSha256, submissionId } = {}, lastHop) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
  if (Number(row.chain_verified) !== 1) return false;
  if (String(row.claimed_actor == null ? '' : row.claimed_actor) !== 'owner') return false;
  // Identity of the EXACT submission: same session, same delivered-text hash, same submission id. Both
  // sides carry all three for a relayed owner prompt, so a row for ANY other submission never matches.
  if (String(row.ctm_session_id == null ? '' : row.ctm_session_id) !== String(sessionId == null ? '' : sessionId)) return false;
  if (!textSha256 || String(row.text_sha256 == null ? '' : row.text_sha256) !== String(textSha256)) return false;
  if (String(row.submission_id == null ? '' : row.submission_id) !== String(submissionId == null ? '' : submissionId)) return false;
  return Boolean(lastHop) && String(row.attested_by == null ? '' : row.attested_by) === lastHop;
}

/**
 * The OWNER-AUTHORITY check, the second way an entry can be the owner's own prompt (the
 * first is `ownerDeviceChecker`'s passkey-bound device). One BOUNDED read of the session's provenance
 * rows per call — lazy, cached for the call, off the existing read helper (never a second SQL copy) —
 * then the pure predicate above per submission. The switch is read through its OWNED accessor,
 * `env-flags.js#provenanceAuthorityEnabled()` — `lib/env-flags.js` stays the sole reader of the raw
 * `CTM_PROVENANCE_AUTHORITY` name (exactly the shape `CTM_PROVENANCE_SIGN` uses), so this module holds
 * no flag literal of its own. The `CTM_AUTH_TEST_WEBAUTHN` fail-closed switch is honoured the same way:
 * either being `false`/`'0'`/on makes every submission non-authority. Any read fault (missing table,
 * unclassified handle, locked DB) is `false`: fail CLOSED (the entry then refuses the owner's row
 * exactly as today) and never throws.
 * @param {object|null} provenanceDb the handle that holds ctm_prompt_provenance (core)
 * @param {{sessionId:string}} payload the read's own session
 * @returns {(submission:{textSha256:string, submissionId:string})=>boolean}
 */
function ownerAuthorityChecker(provenanceDb, { sessionId } = {}) {
  const enabled = provenanceAuthorityEnabled();
  const testWebauthn = boolFlag('CTM_AUTH_TEST_WEBAUTHN', false);
  const id = String(sessionId == null ? '' : sessionId);
  let rows = null;
  let faulted = false;
  const load = () => {
    if (faulted || rows !== null) return;
    if (!enabled || testWebauthn || !id || !provenanceDb || typeof provenanceDb.prepare !== 'function') {
      faulted = true;
      return;
    }
    try {
      // Parse each row's `hops_json` LAST hop ONCE here, so the per-entry check below never parses
      // JSON — a session with N ledger entries parses at most N hop lists, not N×M.
      rows = readProvenanceAuthorityRows(provenanceDb, { sessionId: id, limit: OWNER_EVIDENCE_ROW_LIMIT })
        .map((row) => ({ row, lastHop: _lastHopOf(row && row.hops_json) }));
    } catch {
      // expected: no ctm_prompt_provenance table (or an unreadable one) is never a signed owner chain —
      // fail closed, and the ledger read's own fault contract is untouched
      faulted = true;
      rows = null;
    }
  };
  return function isOwnerAuthority({ textSha256, submissionId } = {}) {
    if (!enabled || testWebauthn) return false;
    if (!textSha256) return false;
    load();
    if (faulted || !Array.isArray(rows)) return false;
    return rows.some(({ row, lastHop }) => _authorityRowMatches(row, { sessionId: id, textSha256, submissionId }, lastHop));
  };
}

/**
 * The PURE ledger-row → submission mapping. Three belts: the FULL text (ctm_remote_submission_text,
 * until retention prunes a sent row), the 240-char whitespace-collapsed preview, and the 32-hex hash of
 * the raw text. A quote embedded past the preview's 240th character is still caught by the full text;
 * an exact-quote submission is caught by the hash even after the text row is pruned.
 *
 * `deviceId` is the raw column and `ownerDevice` is true for a claimed, passkey-bound,
 * unrevoked, unexpired `ctm_device_tokens` row (see `ownerDeviceChecker`) OR for a submission
 * whose provenance row is a fully verified owner signature chain (see `ownerAuthorityChecker`) — the
 * ONE place either is ever computed, so no caller of the pure matcher can set it. `at` is `created_at`
 * in ms: the entry's own instant, never `updated_at`, which moves forward on later status updates.
 * @param {object} ledgerDb the handle `listRemoteSubmissionsReadonly` read the rows from
 * @param {Array<{message_id?:string,device_id?:string,text_preview?:string,text_hash?:string,
 *   created_at?:number}>} rows
 * @param {{deviceDb?:object|null, nowMs?:number, isOwnerAuthority?:Function}} [options] `deviceDb`
 *   defaults to the ledger handle (both `ctm_remote_submissions` and `ctm_device_tokens` are core, so
 *   it already holds the table); `isOwnerAuthority({textSha256,submissionId})=>boolean` is the
 *   signed-chain check, absent in a caller with no provenance handle (then it is never authority).
 * @returns {Array<{id:string, text:string, preview:string, textHash:string, deviceId:string,
 *   ownerDevice:boolean, at:number|null}>}
 */
function mapSubmissionRows(ledgerDb, rows, options = {}) {
  const nowRaw = Number(options.nowMs);
  const isOwnerDevice = ownerDeviceChecker(options.deviceDb || ledgerDb, Number.isFinite(nowRaw) ? nowRaw : Date.now());
  const isOwnerAuthority = typeof options.isOwnerAuthority === 'function' ? options.isOwnerAuthority : () => false;
  const out = [];
  for (const row of rows || []) {
    // A READ path never runs
    // schema DDL — `getSubmissionText`'s ensure threw CTM_READONLY_HANDLE on the read-pool proxy and
    // turned every evidence read into `evidence_unavailable`. The readonly getter has no ensure.
    const full = getSubmissionTextReadonly(ledgerDb, row.message_id);
    const text = full == null ? '' : String(full);
    const deviceId = String(row.device_id || '');
    // The FULL delivered-text hash the provenance row records (packages/shared/agent-memory-source
    // `sourceTextSha256`). Absent text (a pruned row) carries no hash, so the chain predicate below
    // matches nothing — fail closed, exactly as ownerDeviceChecker does for an absent device row.
    const textSha256 = full == null ? '' : sourceTextSha256(text);
    const submissionId = String(row.message_id || '');
    out.push({
      // The submission's own ledger id (`ctm_remote_submissions.message_id`), carried through so the
      // pure matcher can name its synthetic owner-device row (`submission:<id>`).
      id: submissionId,
      text,
      preview: String(row.text_preview || ''),
      textHash: String(row.text_hash || ''),
      deviceId,
      ownerDevice: isOwnerDevice(deviceId) || isOwnerAuthority({ textSha256, submissionId }),
      at: Number(row.created_at) || null,
    });
  }
  return out;
}

/**
 * Collect one session's owner evidence off the caller's handles. The handles are opaque: the worker
 * passes its single flip-aware read-only proxy for all three (the proxy routes per SQL text), and the
 * in-process caller passes `dbModule.dbFor(...)` handles (exactly what the in-process caller read through).
 * @param {{transcriptDb?:object|null, ledgerDb?:object|null, programDb?:object|null, deviceDb?:object|null,
 *   provenanceDb?:object|null}} handles
 *   `deviceDb` holds `ctm_device_tokens` (the owner-device check); absent, the ledger handle is used,
 *   since both tables are core. `provenanceDb` holds `ctm_prompt_provenance` (the signed-chain
 *   authority check); absent, the CORE LEDGER handle is used (same file) — and if that is absent too,
 *   no signed-chain authority at all (fail closed).
 * @param {{sessionId:string, sinceMs?:number, nowMs?:number, programId?:string|null,
 *   transcriptLimit?:number, rowLimit?:number}} payload
 * @returns {{transcriptRows:Array<object>, programmaticSubmissions:Array<object>, readyTargets:Array<object>}}
 * @throws when the LEDGER read faults for any reason other than a missing table (anti-forgery,
 *   fail closed); the transcript read never throws out of here.
 */
function collectOwnerEvidence(handles = {}, payload = {}) {
  const id = String(payload.sessionId || '').trim();
  if (!id) return emptyOwnerEvidence();
  const sinceRaw = Number(payload.sinceMs);
  const sinceMs = Number.isFinite(sinceRaw) ? sinceRaw : 0;
  const nowRaw = Number(payload.nowMs);
  const nowMs = Number.isFinite(nowRaw) ? nowRaw : Date.now();
  const transcriptLimit = Math.max(1, Number(payload.transcriptLimit) || OWNER_EVIDENCE_TRANSCRIPT_LIMIT);
  const rowLimit = Math.max(1, Number(payload.rowLimit) || OWNER_EVIDENCE_ROW_LIMIT);
  let transcriptRows = [];
  if (handles.transcriptDb) {
    try {
      transcriptRows = mapTranscriptItems(readRecentConversationItems(handles.transcriptDb, {
        sessionId: id, sinceMs, limit: transcriptLimit,
      }));
    } catch {
      // expected: an unreadable transcript is no evidence — the attestation then answers
      // quote_not_found and the grant stays pending for the owner's click card
      transcriptRows = [];
    }
  }
  // The anti-forgery gate. A READ FAILURE here is NOT "no submission": swallowing it would let
  // CTM-typed text pass as the owner's, so it propagates and attemptOwnerWords stays `pending`
  // (`evidence_unavailable`). Only the reader's own "no such table → []" is an honest empty list.
  //
  // The authority checker reads `ctm_prompt_provenance` through its OWN handle
  // (`handles.provenanceDb`) when one is supplied — the read-pool worker passes its flip-aware routed
  // proxy, which routes each table to its own file, and the integration harness passes the core
  // provenance handle. The in-process door (lib/api/session-asks.js#_ownerEvidenceHandles) supplies no
  // `provenanceDb`, so the one fallback is the LEDGER handle — and that reaches the provenance table
  // ONLY when both tables resolve to the SAME file. On a base/core-split deployment they do not: `ctm_remote_submissions` is
  // base-resident (task-manager.db) while `ctm_prompt_provenance` is core (core.db), so the ledger
  // handle carries no provenance table and the checker then sees NO rows — no signed-chain authority
  // (fail closed), never a wrong grant. The device handle is deliberately NOT a fallback (a device
  // token table is a different concern), and no transcript/program handle is ever used. When NEITHER
  // is present the checker is built with `null`, which degrades to NO signed-chain authority (fail
  // closed — today's behaviour) and never throws.
  const provenanceHandle = handles.provenanceDb || handles.ledgerDb || null;
  const isOwnerAuthority = ownerAuthorityChecker(provenanceHandle, { sessionId: id });
  const programmaticSubmissions = handles.ledgerDb
    ? mapSubmissionRows(handles.ledgerDb, listRemoteSubmissionsReadonly(handles.ledgerDb, {
      sessionId: id, sinceMs, limit: rowLimit,
    }), { deviceDb: handles.deviceDb || handles.ledgerDb, nowMs, isOwnerAuthority })
    : [];
  const programId = payload.programId ? String(payload.programId) : null;
  return {
    transcriptRows,
    programmaticSubmissions,
    readyTargets: programId && handles.programDb ? listReadyPushTargets(handles.programDb, programId) : [],
  };
}

/**
 * The read-pool worker's entry point (workers/read-pool-worker.js's `readOwnerEvidence` case). The
 * worker passes its ONE flip-aware read-only proxy for all three sources: the proxy routes per SQL
 * text (firehose to the base file, core/telemetry to their sibling once flipped), so no op ever needs
 * a second handle. payload: { dbPath, sessionId, sinceMs, programId|null, transcriptLimit?, rowLimit? }.
 * @param {object} routedDb the worker's `_readonlyRoutedDb(payload.dbPath)` proxy
 * @param {object} payload the read-pool payload
 * @returns {{transcriptRows:Array<object>, programmaticSubmissions:Array<object>, readyTargets:Array<object>}}
 */
function readOwnerEvidenceInWorker(routedDb, payload) {
  return collectOwnerEvidence({ transcriptDb: routedDb, ledgerDb: routedDb, programDb: routedDb, deviceDb: routedDb }, payload);
}

module.exports = {
  collectOwnerEvidence,
  readOwnerEvidenceInWorker,
  emptyOwnerEvidence,
  mapTranscriptItems,
  mapSubmissionRows,
  ownerAuthorityChecker,
  provenanceAuthorityRowMatches,
  OWNER_EVIDENCE_ROW_LIMIT,
  OWNER_EVIDENCE_TRANSCRIPT_LIMIT,
  USER_ITEM_KINDS,
};
