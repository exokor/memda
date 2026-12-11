'use strict';

/*
 * Persistence substep (packages/agent/): canonical
 * SOURCE CUSTODY on the conversation store — the typed write door, the bounded window read, and the
 * parse/validate adapter every other reader shares.
 *
 * WHAT THIS MODULE IS. `conversation_text_items_v2.authority_json` (migration v63) holds the canonical
 * serialization of ONE `BoundSourceAuthority` produced by the SHARED pure binder
 * (`packages/shared/agent-memory-source-binding.js`). This module never re-implements that algorithm — it
 * delegates to `readBoundSourceAuthority` / `validateStoredSourceAuthority` and adds only the two
 * things the binder cannot know: how the value is attached to a stored row, and how a stored row is
 * read back. There is NO second copy of a binding rule here.
 *
 * THE WRITE DOOR. `commitConversationBatchV2(db, batch)` accepts an OPTIONAL
 * `batch.originBindings` — a `Map` from stable key to a GENUINE sealed entry returned by the shared
 * binder IN THIS PROCESS. Nothing else establishes authority:
 *   - the seal itself is checked FIRST (`isSealedPromptOrigin`) — a spread, a JSON round-trip, a
 *     `structuredClone` or any other copy is refused, and the raw JSON length is bounded BEFORE it is
 *     parsed;
 *   - the shared reader re-derives the exact source revision from the row's own text and the exact
 *     half-open interval from the entry's retained custody (`readBoundSourceAuthority`);
 *   - the binding's CTM root must BE the stored row's own `session_id`;
 *   - `item.authority_json` / `item.origin_authority` / `item.actor` / `item.source` / any other
 *     serialized candidate is NEVER read: generic item JSON cannot write authority (admission rejects
 *     unknown durable fields outright, and nothing here consults one).
 *
 * THE RETAINED PEER RECEIPT. Alongside the document a sealed entry may carry a SECOND flat
 * field, `custody_peer_instance_id` — the instance id of the paired CTM service whose authenticated
 * principal admitted this fact on the RECEIVING side (`lib/conversation-replica-custody.js`). It is
 * accepted only from the same genuine process-local seal, only when BOUNDED, and only while the
 * document itself validates as PROVED; it is then stored in `authority_peer_instance_id` in the SAME
 * UPDATE as the proof. An invalid, unknown or cleared proof stores '' — a receipt never outlives the
 * proof it belongs to, and a peer-only change is a real metadata change (one corrected outbox event and
 * one clock seq), never a silent no-op. Nothing reads a receipt from an item object, a wire entry field
 * or a JSON clone: the seal is membership, so a serialized entry cannot write either column.
 * A supplied map is honored IN FULL OR NOT AT ALL: one entry that is unsealed, oversized, mis-keyed, or
 * bound to different text/positions/root discards the WHOLE map (no partial convenient subset). The
 * batch itself still commits with ordinary content semantics, and a refusal is never an early return: the
 * ordinary clearing pass still drops a proof that this batch's content correction invalidated, exactly as
 * if no map had been supplied.
 *
 * OWNER VS MACHINE. A proved actor is persisted exactly as the journal states it — `application` and
 * `peer` proofs are retained as such, and `user_prompt`/`human` provenance is NOT owner proof. An
 * `owner` envelope is retained only on a row that is a `user_prompt` with `human` provenance; any other
 * kind/provenance cannot retain (or acquire) one. An `unknown` envelope WITH retained custody is
 * persisted too, so a later batch can complete it.
 *
 * THE WINDOW READ. `readConversationOriginWindow` is the bounded, indexed read the later
 * transcript ingestor will use: exact root session + provider lifetime + source id + source fingerprint,
 * one half-open source-position span, at most `limit + 1` rows, and an explicit `overflow` answer
 * instead of a partial window that would read as "those prompts do not exist". Hidden rows are included
 * (a hidden record is still an occurrence witness for the binder), and no actor is classified here. A
 * missing column/table and a malformed limit/identity answer a bounded typed `unknown`.
 *
 * COMPLETENESS IS BOUNDED-LOCAL. `custody_incomplete` speaks only about the rows this one call returned
 * (see the function's own doc for its exact meaning, and `null` for "undeterminable"). The read performs
 * NO scan outside its window — an earlier version's whole-session `LIMIT 1` probe is gone, because one
 * legacy row outside the window would have poisoned every later window forever. Global custody
 * completeness is the INGESTOR's statement, made from real source positions; this reader never makes it.
 */

const {
  isBoundedId,
  isSha256Hex,
  isSealedPromptOrigin,
} = require('@memda/shared/agent-memory-contract');
const {
  AUTHORITY_MAX_CHARS,
  validateStoredSourceAuthority,
} = require('@memda/shared/agent-memory-source-binding');
const { _hasTable } = require('./read-pool-schema-statement');
const {
  ITEMS_TABLE,
  AUTHORITY_COLUMN,
  PEER_COLUMN,
  ORIGIN_CUSTODY_EXPR,
  ORIGIN_CUSTODY_FIELD_EXPR,
  ensureConversationOriginCustodySchema,
  conversationOriginCustodyColumnPresent,
  conversationOriginCustodyReceiptColumnPresent,
} = require('./migrations/v63-conversation-origin-custody');

// The shared binder's own batch bound: more bindings than it could ever have produced in one window is
// a refusal, never a truncation.
const MAX_ORIGIN_BINDINGS = 500;
// The window read's own bound (`limit: 500`). One extra row is read to make overflow explicit.
const WINDOW_DEFAULT_LIMIT = 500;
const WINDOW_MAX_LIMIT = 500;
const PLACEMENT_TABLE = 'conversation_item_placement_v2';

// A closed, fixed literal vocabulary: no reader ever sees exception text, a path or a value echoed back
// as a reason.
const CUSTODY_UNKNOWN_REASONS = Object.freeze([
  'store_unavailable', 'custody_schema_absent', 'window_identity_invalid', 'window_range_invalid',
  'window_limit_invalid', 'window_query_failed', 'window_custody_unverified',
]);

function _unknown(reason) {
  if (!CUSTODY_UNKNOWN_REASONS.includes(reason)) throw new TypeError('custody reason outside the closed vocabulary');
  // `custody_incomplete: null` is the typed "indeterminable" answer: an unknown read makes NO statement
  // about completeness in either direction, and 0 must never be inferred from a refusal.
  return { state: 'unknown', reason, rows: [], overflow: false, custody_incomplete: null };
}

function _isPosition(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function _isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function _hasColumn(db, table, column) {
  try {
    return db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
  } catch {
    return false;
  }
}

/**
 * Parse + validate ONE stored `authority_json` against what the CALLER's own trusted read established,
 * returning the shared validated envelope (`proved` or `unknown`) or null. Never mints a seal: a
 * validated document is not proof of provenance.
 *
 * `exact` supplies the values the caller really knows — the row's `stable_key`, its exact `text`, and
 * (where the caller owns one) `ctm_session_id`, the half-open interval, or the source identity. Any
 * field the caller does NOT know is taken from the entry's own RETAINED custody, which is
 * permits as internal custody: positions are never fabricated, they come from the sealed/stored binding
 * itself, and every other field is re-derived and re-checked by the shared validator. Callers must
 * still test `state === 'proved'` (and the actor) themselves.
 */
function readStoredSourceCustody(rawJson, exact = {}) {
  if (typeof rawJson !== 'string' || rawJson.length === 0 || rawJson.length > AUTHORITY_MAX_CHARS) return null;
  const binding = _retainedCustody(rawJson);
  if (binding === null) return null;
  const pick = (name, fallback) => (exact[name] === undefined ? fallback : exact[name]);
  return validateStoredSourceAuthority(
    rawJson,
    {
      stable_key: pick('stable_key', binding.stable_key),
      text: exact.text,
      source_position_start: pick('source_position_start', binding.position_start),
      source_position_end: pick('source_position_end', binding.position_end),
    },
    {
      ctm_session_id: pick('ctm_session_id', binding.ctm_session_id),
      provider_session_id: pick('provider_session_id', binding.provider_session_id),
      source_id: pick('source_id', binding.source_id),
      source_fingerprint: pick('source_fingerprint', binding.source_fingerprint),
      position_unit: pick('position_unit', binding.position_unit),
      window_end: pick('window_end', binding.window_end),
    },
  );
}

/**
 * The retained custody the entry itself carries — the ONLY source of positions the write door is
 * allowed to use (a caller-supplied position would be a second authority). Returns null for anything
 * that is not a readable binding object with two positions; every field is re-validated by the shared
 * reader afterwards.
 */
function _retainedCustody(rawJson) {
  if (typeof rawJson !== 'string' || rawJson.length === 0 || rawJson.length > AUTHORITY_MAX_CHARS) return null;
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  const binding = _isPlainObject(parsed) ? parsed.binding : null;
  if (!_isPlainObject(binding)) return null;
  if (!_isPosition(binding.position_start) || !_isPosition(binding.position_end)) return null;
  return binding;
}

/**
 * The flat shape of a genuine sealed entry: the shared binder's own two fields, optionally followed by
 * the one extra field the replica door adds (`custody_peer_instance_id`). Public keys are read as DATA
 * in canonical order, exactly like the shared fence reader does, and only PRIMITIVE values are allowed —
 * the seal already refused accessors, nested objects and symbol keys, so this is a shape check over an
 * object this process sealed, never a parse of caller JSON.
 *
 * Returns `{stableKey, rawJson, peer, hasReceipt}` (peer '' when the entry carries no receipt, or a
 * value that is not a bounded id), or null for anything else.
 */
function _sealedEntryFields(entry) {
  if (!isSealedPromptOrigin(entry)) return null;
  const keys = Reflect.ownKeys(entry).filter((key) => typeof key === 'string');
  const twoKeys = keys.length === 2 && keys[0] === 'stable_key' && keys[1] === 'authority_json';
  const threeKeys = keys.length === 3 && keys[0] === 'stable_key' && keys[1] === 'authority_json'
    && keys[2] === 'custody_peer_instance_id';
  if (!twoKeys && !threeKeys) return null;
  if (typeof entry.stable_key !== 'string' || typeof entry.authority_json !== 'string') return null;
  // The raw JSON is bounded BEFORE anything parses it. A non-bounded peer is not a refusal of the
  // document: it simply is not a receipt, so the row's peer column is written ''.
  const peer = threeKeys && isBoundedId(entry.custody_peer_instance_id) ? entry.custody_peer_instance_id : '';
  return { stableKey: entry.stable_key, rawJson: entry.authority_json, peer, hasReceipt: threeKeys };
}

/**
 * Validate ONE sealed entry against the exact stored row it claims. The seal is tested FIRST (a spread,
 * a JSON round-trip or a `structuredClone` is refused because it is not in this process's seal WeakSet)
 * and the raw JSON is bounded BEFORE it is parsed; the shared read door then re-derives the row's own
 * text revision, interval and CTM root, so a wrong key, wrong text, wrong positions or a forged
 * document all fail here. Returns `{authority, peer}` (peer '' unless the document is PROVED) or null.
 */
function readSealedOriginBindingReceipt(entry, row) {
  const fields = _sealedEntryFields(entry);
  if (fields === null) return null;
  if (fields.stableKey !== row.stableKey) return null;
  // `readStoredSourceCustody` is this module's own adapter over the SHARED validator: it binds the
  // row's exact stable key, exact text and exact CTM root, takes the interval from the entry's retained
  // custody (never a caller-supplied position), and recomputes the source hash, the binding revision and
  // the immutable origin revision. It is used here rather than `readBoundSourceAuthority` only because
  // that reader's contract is the binder's EXACT two-field shape, which a receipt-carrying entry is not.
  const authority = readStoredSourceCustody(fields.rawJson, {
    stable_key: row.stableKey, text: row.text, ctm_session_id: row.sessionId,
  });
  if (authority === null || authority.binding === null) return null;
  // A receipt is a statement about an ADMITTED PROOF. An unknown envelope keeps its retained custody for
  // a later batch but carries no issuer, so it can never preserve (or acquire) a peer.
  return { authority, peer: authority.state === 'proved' ? fields.peer : '' };
}

/**
 * The validated envelope of one sealed entry, or null — the historical two-field contract, kept as an
 * exported read for callers that only need the document (see `readSealedOriginBindingReceipt` for the
 * document plus its retained peer receipt).
 */
function readSealedOriginBinding(entry, row) {
  const sealed = readSealedOriginBindingReceipt(entry, row);
  return sealed === null ? null : sealed.authority;
}

/**
 * The ROW CONTRACT a positive `owner` envelope needs: the row must itself be a HUMAN prompt. Exported so
 * every reader that has to decide "may this row carry owner custody?" asks the ONE definition instead of
 * re-deriving it (lib/agent-memory-source-scope.js checks it against the row's own provenance column, and
 * the write door below checks it against the incoming item). A legacy handle whose schema predates the
 * column reads as '' — and '' is never `human`.
 */
function ownerRowContract(row) {
  return !!row && row.kind === 'user_prompt' && row.provenance === 'human';
}

/**
 * May this envelope be RETAINED on this row? An `owner` proof requires the row contract a positive
 * owner needs (`user_prompt` + `human` provenance); every other actor is persisted exactly as the
 * journal states it, and an `unknown` envelope keeps its retained custody for a later batch.
 */
function _retainable(authority, row) {
  if (!_isPlainObject(authority)) return false;
  if (authority.state !== 'proved') return true;
  if (!_isPlainObject(authority.origin) || authority.origin.actor !== 'owner') return true;
  return ownerRowContract(row);
}

/**
 * Read + validate `batch.originBindings`. Absent is fine (no new authority). Anything that is not a Map,
 * or that carries more than the binder's own batch bound, is a whole-map refusal.
 */
function _readBindingsMap(originBindings) {
  if (originBindings === undefined || originBindings === null) return { ok: true, entries: null };
  if (!(originBindings instanceof Map)) return { ok: false, entries: null };
  if (originBindings.size > MAX_ORIGIN_BINDINGS) return { ok: false, entries: null };
  return { ok: true, entries: originBindings };
}

/**
 * Apply canonical source custody to the rows this batch just wrote, INSIDE the caller's firehose
 * transaction and BEFORE its outbox/clock loops, so an authority-only change is atomic with, and
 * visible to, the same outbox event and replica clock as the content it describes.
 *
 * An authority-only update adds the row's stable key to `changed` as `corrected` (unless the row is
 * already `new`/`deleted` in this batch), reusing the stored `content_hash` and `session_id`; it never
 * touches `content_version`, so the metadata path keeps its existing convention and no artificial
 * second content revision is invented.
 *
 * A REFUSED map (`refused: true`) contributes no authority, but it never skips the clearing half of the
 * door: a row whose content this batch corrected still loses a proof the correction invalidated, exactly
 * as if the caller had supplied no map at all.
 *
 * @returns {{supported:boolean, applied:number, cleared:number, refused:boolean}}
 */
function _rowView(row) {
  return {
    stableKey: row.stable_key,
    sessionId: row.session_id,
    kind: row.kind,
    text: row.text,
    provenance: row.provenance,
    storedJson: typeof row.authority_json === 'string' ? row.authority_json : '',
    // A half-v63 handle (authority column, no receipt column) reads '' — unknown, never invented.
    storedPeer: typeof row.authority_peer_instance_id === 'string' ? row.authority_peer_instance_id : '',
    contentHash: row.content_hash,
  };
}

function applyConversationOriginCustody(db, { items = [], originBindings, changed } = {}) {
  const report = { supported: false, applied: 0, cleared: 0, receipts: 0, refused: false };
  if (!db || typeof db.prepare !== 'function') return report;
  if (!changed || typeof changed.set !== 'function') return report;
  if (!conversationOriginCustodyColumnPresent(db)) return report;
  report.supported = true;

  const bindings = _readBindingsMap(originBindings);
  // The receipt column is part of the SAME unlanded v63 ensure, so a handle that took this step before
  // it existed converges here (idempotent DDL, one probe) instead of forcing a second statement shape.
  if (!conversationOriginCustodyReceiptColumnPresent(db)) {
    ensureConversationOriginCustodySchema(db);
  }
  const selectRow = db.prepare(`
    SELECT stable_key, session_id, kind, text, provenance, authority_json,
           ${PEER_COLUMN} AS authority_peer_instance_id, content_hash
      FROM ${ITEMS_TABLE} WHERE stable_key = ?
  `);
  // Every row this batch WROTE, plus (below) any row a supplied binding names: an authority-only
  // completion for a prompt an earlier batch admitted is exactly what a later assistant batch is for, so
  // a binding is never silently dropped just because its row is not in this batch.
  const targets = new Map();
  for (const entry of items) {
    const item = entry && entry.item;
    if (!item || !isBoundedId(item.stableKey) || targets.has(item.stableKey)) continue;
    const stored = selectRow.get(item.stableKey);
    if (stored) targets.set(item.stableKey, _rowView(stored));
  }

  // Pass 1 — PREVALIDATE every supplied entry that names a stored row against that EXACT row. This pass
  // writes NOTHING. One unacceptable entry refuses the WHOLE map: a caller never gets the convenient
  // subset of its own claims. That refusal is deliberately NOT an early return, though — pass 2 still
  // runs its ordinary clearing rule, so a row whose content this batch corrected can never keep a proof
  // the correction invalidated just because the replacement map was bad. An entry naming a stable key
  // with no row anywhere is IGNORED: it cannot create authority, and refusing the map for it would let one
  // filtered item silently void a whole window of real bindings.
  const accepted = new Map();
  if (!bindings.ok) report.refused = true;
  if (!report.refused && bindings.entries) {
    for (const [stableKey, entry] of bindings.entries) {
      if (typeof stableKey !== 'string' || !isBoundedId(stableKey)) {
        report.refused = true;
        break;
      }
      let row = targets.get(stableKey);
      if (!row) {
        const stored = selectRow.get(stableKey);
        if (!stored) continue;
        row = _rowView(stored);
        targets.set(stableKey, row);
      }
      const sealed = readSealedOriginBindingReceipt(entry, row);
      if (sealed === null) {
        report.refused = true;
        break;
      }
      accepted.set(stableKey, { entry, authority: sealed.authority, peer: sealed.peer, row });
    }
  }
  // A refused map supplies no authority at all — but pass 2 keeps its obligation to the rows it did write.
  if (report.refused) accepted.clear();

  // Pass 2 — write. Unchanged custody is a true zero-write: no UPDATE runs, so no outbox row and no
  // clock seq are produced for it.
  const updateAuthority = db.prepare(`
    UPDATE ${ITEMS_TABLE} SET ${AUTHORITY_COLUMN} = ?, ${PEER_COLUMN} = ?
     WHERE stable_key = ? AND (${AUTHORITY_COLUMN} IS NOT ? OR ${PEER_COLUMN} IS NOT ?)
  `);
  for (const [stableKey, row] of targets) {
    let next = row.storedJson;
    let nextPeer = row.storedPeer;
    const supplied = accepted.get(stableKey);
    if (supplied) {
      // A supplied entry is an EXPLICIT new statement about this row: when it is retained, the receipt
      // travels with the proof it was admitted for (and an entry with no receipt clears a stale peer);
      // when the proof itself is not retainable, both columns are cleared together.
      if (_retainable(supplied.authority, row)) {
        next = supplied.entry.authority_json;
        nextPeer = supplied.peer;
      } else {
        next = '';
        nextPeer = '';
      }
    } else if (row.storedJson !== '') {
      // No new binding: the old proof survives only while the row's own exact source text and the
      // actor/kind contract still hold. A re-read of the STORED document (never a caller claim) decides,
      // so unchanged content with no new authority keeps its proof, while a changed text, a changed kind
      // or a broken owner contract drops it — and its receipt is cleared WITH the proof it belongs to.
      const custody = readStoredSourceCustody(row.storedJson, {
        stable_key: stableKey, text: row.text, ctm_session_id: row.sessionId,
      });
      next = _retainable(custody, row) ? row.storedJson : '';
      if (next === '') nextPeer = '';
    }
    // A peer-only change (a receipt replaced where the document is byte-identical) is a real metadata
    // change: it runs the same UPDATE, reports as applied, and rides the same corrected outbox row and
    // clock seq as a document change would.
    if (next === row.storedJson && nextPeer === row.storedPeer) continue;
    const info = updateAuthority.run(next, nextPeer, stableKey, next, nextPeer);
    if (!info.changes) continue;
    if (next === '' && row.storedJson !== '') report.cleared += 1; else report.applied += 1;
    if (nextPeer !== '') report.receipts += 1;
    const prior = changed.get(stableKey);
    if (!prior || prior.kind === 'placement') {
      changed.set(stableKey, {
        kind: 'corrected',
        hashBytes: row.contentHash,
        sessionId: row.sessionId,
      });
    }
  }
  return report;
}

/**
 * Would this batch INVALIDATE the custody already stored on the rows it carries? A bounded, read-only
 * pre-flight for `commitConversationBatchV2`'s cursor/digest no-op.
 *
 * WHY IT EXISTS. The accepted digest is computed from (stable key, content hash, position key), and the
 * content hash is `contentHash(kind, text)` — it does NOT cover provenance. So a batch that only tightens
 * the row's provenance (`human` -> `peer`/`harness_context`) has the SAME accepted digest as the batch
 * already accepted, and the store's early no-op would return before the ordinary clearing/metadata pass
 * ever ran, leaving an owner proof on a row that is no longer a human prompt. This helper answers exactly
 * that question, so the caller may take the no-op ONLY when nothing would change.
 *
 * WHAT IT DECIDES, and why it cannot disagree with the ordinary pass: for every row this batch brings
 * that still has stored custody, the SAME shared validator (`readStoredSourceCustody`) and the SAME
 * retention policy (`_retainable`) the write door uses are applied to the INCOMING key/text/root/kind/
 * provenance. `invalidating: false` therefore means the ordinary clearing pass would write nothing for
 * these rows, and the no-op is sound.
 *
 * BOUNDS. At most the write door's own `MAX_ORIGIN_BINDINGS` candidates, each one indexed primary-key
 * lookup — never a scan of the session or the table. More candidates than that answers
 * `invalidating: true, overflow: true`: the conservative bypass, never a partial read that could claim
 * "nothing changes". A row with no stored custody at all (`''` — every legacy/no-authority row, and the
 * replay of any ordinary batch) is skipped, so those replays stay true no-ops.
 *
 * @param {object} db
 * @param {{items?: Array<{item?:object}|object>}} options normalized batch entries (or bare items)
 * @returns {{invalidating:boolean, overflow:boolean, checked:number}}
 */
function conversationItemsInvalidateCustody(db, { items = [] } = {}) {
  const report = { invalidating: false, overflow: false, checked: 0 };
  // A handle that cannot answer at all is the conservative answer: the caller takes the ordinary path.
  if (!db || typeof db.prepare !== 'function') return { ...report, invalidating: true };
  if (!Array.isArray(items) || items.length === 0) return report;
  if (items.length > MAX_ORIGIN_BINDINGS) return { ...report, invalidating: true, overflow: true };
  if (!conversationOriginCustodyColumnPresent(db)) return report;
  let selectRow;
  try {
    selectRow = db.prepare(`
      SELECT stable_key, session_id, kind, text, provenance, ${AUTHORITY_COLUMN}
        FROM ${ITEMS_TABLE} WHERE stable_key = ?
    `);
  } catch {
    return { ...report, invalidating: true };
  }
  const seen = new Set();
  for (const entry of items) {
    const item = entry && entry.item && typeof entry.item === 'object' ? entry.item : entry;
    const stableKey = item && item.stableKey;
    if (!isBoundedId(stableKey) || seen.has(stableKey)) continue;
    seen.add(stableKey);
    let stored;
    try {
      stored = selectRow.get(stableKey);
    } catch {
      return { ...report, invalidating: true };
    }
    if (!stored) continue; // no row: this batch cannot invalidate what does not exist
    report.checked += 1;
    const storedJson = typeof stored[AUTHORITY_COLUMN] === 'string' ? stored[AUTHORITY_COLUMN] : '';
    if (storedJson === '') continue; // no proof to invalidate (legacy/no-authority rows stay no-ops)
    // Unreadable OR no-longer-retainable custody is invalidating: the ordinary pass would clear it, so the
    // fast path must not be taken.
    const envelope = readStoredSourceCustody(storedJson, {
      stable_key: stableKey, text: item.text, ctm_session_id: item.sessionId,
    });
    if (envelope === null || !_retainable(envelope, item)) return { ...report, invalidating: true };
  }
  return report;
}

/**
 * The bounded, indexed source window read. Exact identity prefix + one half-open
 * source-position span, `limit + 1` rows so overflow is EXPLICIT ("the window is bigger than you asked
 * for") instead of a partial page that would silently assert uniqueness over the rows it happened to
 * return.
 *
 * Rows carry the exact stored text/kind/provenance and the custody positions a caller needs to feed the
 * shared binder; hidden rows are included (a hidden record is still an occurrence witness). No actor is
 * classified here, and no position is ever fabricated: a row whose custody is empty, malformed or
 * legacy simply cannot be positioned, so it does not appear in the window at all.
 *
 * `custody_incomplete` is BOUNDED-LOCAL, and this is its exact meaning: it counts the rows THIS call
 * returned whose stored custody the shared validator cannot accept as a well-formed authority document
 * for its own key/text/root (0 = every row read here validated; a positive count = that many returned rows
 * could not be read; `null` = undeterminable, i.e. the call answered `unknown`/`overflow` and read no
 * window at all). It is NOT, and must never be read as, a statement that the session's or the source's
 * custody is GLOBALLY complete: a row whose custody is missing or unparseable cannot be positioned by the
 * indexed predicate, so it is invisible to this query and is not counted here. The earlier version of this
 * reader ran an unbounded `SELECT 1 … LIMIT 1` over the whole session for that claim; that scan is gone,
 * because one legacy row outside the window would have poisoned every later window forever. Global
 * completeness is the INGESTOR's statement, made from real source positions — a caller that needs it must
 * establish it that way, never by inferring it from this field.
 */
function readConversationOriginWindow(db, options = {}) {
  const {
    ctmSessionId, providerSessionId, sourceId, sourceFingerprint,
    startPosition, endPosition, limit = WINDOW_DEFAULT_LIMIT,
  } = options || {};
  if (!db || typeof db.prepare !== 'function') return _unknown('store_unavailable');
  if (!isBoundedId(ctmSessionId) || !isBoundedId(providerSessionId) || !isBoundedId(sourceId)
      || !isSha256Hex(sourceFingerprint)) {
    return _unknown('window_identity_invalid');
  }
  if (!_isPosition(startPosition) || !_isPosition(endPosition) || endPosition <= startPosition) {
    return _unknown('window_range_invalid');
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > WINDOW_MAX_LIMIT) {
    return _unknown('window_limit_invalid');
  }
  if (!_hasTable(db, ITEMS_TABLE) || !_hasColumn(db, ITEMS_TABLE, AUTHORITY_COLUMN)) {
    return _unknown('custody_schema_absent');
  }
  const hasPlacement = _hasTable(db, PLACEMENT_TABLE);
  const placementJoin = hasPlacement
    ? `LEFT JOIN ${PLACEMENT_TABLE} p ON p.session_id = t.session_id AND p.stable_key = t.stable_key`
    : '';
  const visibleExpr = hasPlacement ? 'COALESCE(p.visible, 0)' : '0';
  let rows;
  try {
    rows = db.prepare(`
      SELECT t.stable_key AS stable_key, t.session_id AS session_id, t.kind AS kind, t.text AS text,
             t.provenance AS provenance, t.turn_id AS turn_id, t.created_at_ms AS created_at_ms,
             t.${AUTHORITY_COLUMN} AS authority_json,
             ${ORIGIN_CUSTODY_EXPR.positionStart} AS position_start,
             ${ORIGIN_CUSTODY_FIELD_EXPR.positionEnd} AS position_end,
             ${ORIGIN_CUSTODY_FIELD_EXPR.windowEnd} AS window_end,
             ${ORIGIN_CUSTODY_FIELD_EXPR.positionUnit} AS position_unit,
             ${visibleExpr} AS visible
        FROM ${ITEMS_TABLE} t
        ${placementJoin}
       WHERE t.session_id = ?
         AND ${ORIGIN_CUSTODY_EXPR.providerSessionId} = ?
         AND ${ORIGIN_CUSTODY_EXPR.sourceId} = ?
         AND ${ORIGIN_CUSTODY_EXPR.sourceFingerprint} = ?
         AND ${ORIGIN_CUSTODY_EXPR.positionStart} >= ?
         AND ${ORIGIN_CUSTODY_EXPR.positionStart} < ?
       ORDER BY ${ORIGIN_CUSTODY_EXPR.positionStart}, t.stable_key
       LIMIT ?
    `).all(ctmSessionId, providerSessionId, sourceId, sourceFingerprint, startPosition, endPosition, limit + 1);
  } catch {
    return _unknown('window_query_failed');
  }
  if (rows.length > limit) {
    // An overflow carries no window, so it makes no completeness statement: null, never 0.
    return { state: 'overflow', reason: null, rows: [], overflow: true, custody_incomplete: null, limit };
  }
  // BOUNDED-LOCAL completeness over EXACTLY the rows this query returned (see the doc above). Each row is
  // judged by the shared validator against its own key/text/root; a row it cannot accept — missing,
  // non-JSON, or JSON that is not a valid authority document for this row — counts as incomplete, because
  // "returned something I cannot read" is never "complete". The OLD whole-session `SELECT 1 … LIMIT 1`
  // scan is deliberately gone: it was unbounded and one legacy row outside the window poisoned every
  // later window permanently. If this local check itself cannot run, the read answers a typed unknown
  // rather than claiming either answer.
  let incomplete = 0;
  try {
    for (const row of rows) {
      const envelope = readStoredSourceCustody(
        typeof row.authority_json === 'string' ? row.authority_json : '',
        { stable_key: row.stable_key, text: row.text, ctm_session_id: row.session_id },
      );
      if (envelope === null) incomplete += 1;
    }
  } catch {
    return _unknown('window_custody_unverified');
  }
  return {
    state: 'ok',
    reason: null,
    overflow: false,
    limit,
    custody_incomplete: incomplete,
    rows: rows.map((row) => ({
      stable_key: row.stable_key,
      session_id: row.session_id,
      kind: row.kind,
      text: row.text,
      provenance: row.provenance,
      turn_id: row.turn_id,
      created_at_ms: row.created_at_ms === null || row.created_at_ms === undefined ? null : Number(row.created_at_ms),
      visible: Number(row.visible) === 0 ? 0 : 1,
      source_position_start: row.position_start,
      source_position_end: row.position_end,
      window_end: row.window_end,
      position_unit: row.position_unit,
      authority_json: typeof row.authority_json === 'string' ? row.authority_json : '',
    })),
  };
}

/**
 * The change-feed's own custody projection: the SQL column expression to select (or the literal empty
 * string on a handle that predates migration 63) plus the `origin_schema` the page may advertise. A
 * page that cannot read the column must NOT claim custody: `origin_schema: 0`.
 */
function conversationChangeFeedCustody(db) {
  const present = conversationOriginCustodyColumnPresent(db);
  return {
    originSchema: present ? 1 : 0,
    // Only a syntactically valid JSON OBJECT is handed to the mapper: a legacy, truncated or otherwise
    // corrupt value reads as the empty unknown rather than as a claim the page cannot back.
    columnSql: present
      ? `CASE WHEN json_valid(t.${AUTHORITY_COLUMN}) AND json_type(t.${AUTHORITY_COLUMN}) = 'object'`
        + ` THEN t.${AUTHORITY_COLUMN} ELSE '' END AS authorityJson`
      : "'' AS authorityJson",
  };
}

/**
 * The bounded stored-custody string a feed item may carry, or the empty string. Never a parse result and
 * never a truncated value: an oversized, non-string or legacy value reads as `''` (unknown), and the
 * page's `origin_schema` says how to read that.
 */
function boundedStoredCustody(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > AUTHORITY_MAX_CHARS) return '';
  return value;
}

/**
 * The bounded retained-peer receipt a stored row may carry, or ''. Never a repaired value: a non-string,
 * an empty string, a control-byte value or an over-long id is NO receipt (the historical local/unattested
 * answer), and a legacy/half-v63 handle whose column is absent reads '' by construction.
 */
function boundedStoredReceipt(value) {
  return isBoundedId(value) ? value : '';
}

module.exports = {
  MAX_ORIGIN_BINDINGS,
  WINDOW_DEFAULT_LIMIT,
  WINDOW_MAX_LIMIT,
  CUSTODY_UNKNOWN_REASONS,
  applyConversationOriginCustody,
  conversationItemsInvalidateCustody,
  readConversationOriginWindow,
  readStoredSourceCustody,
  readSealedOriginBinding,
  readSealedOriginBindingReceipt,
  ownerRowContract,
  conversationChangeFeedCustody,
  boundedStoredCustody,
  boundedStoredReceipt,
};
