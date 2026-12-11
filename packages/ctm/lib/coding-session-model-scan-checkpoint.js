'use strict';

/*
 * WP1B -- the CLOSED checkpoint contract, extracted from lib/coding-session-model-scan.js so the
 * scanner keeps to the bounded, reviewable size it promises.
 *
 * This module is a PURE LEAF: it has no filesystem access, no transcript I/O, no provider decoder and
 * no database. It answers exactly one question -- "is this value a legal cursor we may resume from?" --
 * and it answers it TOTALLY (never throws) and EXACTLY (the published key set only, refuse rather than
 * coerce). It also owns the one copy of the resource constants, so the scanner and the runtime cannot
 * drift onto two different budgets.
 */

const crypto = require('node:crypto');

const SCHEMA_VERSION = 1;

// Criterion 5: the resource constants, in one place. These are SCHEDULING bounds on work, not OS
// limits: they say how much a single tick may look at, never how large a file may be.
const TICK_BUDGET_BYTES = 2 * 1024 * 1024;
const RECORD_CAP_BYTES = 1024 * 1024;
const SEARCH_BLOCK_BYTES = 64 * 1024;
const MAX_PARSED_RECORDS = 1024;
const MAX_ITERATIONS = 1024;
const ORIGINAL_TAIL_BYTES = 512 * 1024;
const CHECKPOINT_MAX_BYTES = 16 * 1024;
const SLICE_BYTES = 256 * 1024;
const MAX_PENDING_TERMINALS = 4;
const MAX_TERMINALS_TOTAL = 8;
const HEAD_ANCHOR_BYTES = 4 * 1024;
const EDGE_ANCHOR_BYTES = 256;
// Held back from the scan phase so the post-read identity proof (pinned descriptor fstat, logical
// source stat and the anchor rereads) is always affordable.
const POST_PROOF_RESERVE_BYTES = 64 * 1024;

// Criterion 5: the archive policy is the native-subagent-review-page policy, reused verbatim.
const ARCHIVE_LIMITS = Object.freeze({
  maxDecodeFrameBytes: 4 * 1024 * 1024,
  maxDecodedBytesTotal: 4 * 1024 * 1024,
  maxCompressedBytesTotal: 4 * 1024 * 1024,
  allowUnknownFrameSize: false,
});

// Facet/reason bits for Lane.gapMask. Facet bits say "a required facet could be missing in here";
// reason bits say WHY (criterion 16: gap spans are bounded conservative envelopes, not lists).
const GAP = Object.freeze({
  SELECTION: 1,
  COMPLETED: 2,
  CONTEXT: 4,
  RECORD_BOUND: 8,
  MALFORMED: 16,
  TERMINAL_OVERFLOW: 32,
  READ_BLOCKED: 64,
});

const SCAN_SOURCES = Object.freeze(['transcript:identity', 'transcript:turn', 'codex:thread-settings', 'codex:turn-context', 'db:restore']);
/*
 * G2-9: a ref is only valid in the slot AND for the PROVIDER its own decoder produces it for. A Codex
 * settings ref in a Claude checkpoint (or a Claude turn ref in a Codex one) is not a fact, whatever its
 * offsets look like.
 */
const PROVIDER_SOURCES = Object.freeze({
  claude: Object.freeze({ selection: Object.freeze(['transcript:identity']), completed: Object.freeze(['transcript:turn']) }),
  codex: Object.freeze({ selection: Object.freeze(['codex:thread-settings']), completed: Object.freeze(['codex:turn-context']) }),
});
const SELECTION_KINDS = Object.freeze(['alias', 'policy', 'concrete']);
const TERMINAL_OUTCOMES = Object.freeze(['completed', 'failed', 'aborted']);
const CONTEXT_OUTCOMES = Object.freeze(['pending', 'completed', 'failed', 'aborted', 'unknown']);
const COVERAGE_STATES = Object.freeze(['pending', 'found', 'absent', 'gap']);
const CONTEXT_COVERAGE_STATES = Object.freeze(['not_applicable', 'pending', 'found', 'absent', 'gap']);
const BLOCKED_REASONS = Object.freeze([
  'record_bound_exceeded', 'malformed_record', 'terminal_marker_bound', 'eof_incomplete',
  'archive_frame_refused', 'read_unavailable', 'gap_in_suffix',
  // gen13 rule 2 (explicitly authorized bounded enum): the context/terminal pair cannot be read under the
  // fixed policy, so it is a persistent NON-RUNNABLE verdict until the source or the ref changes -- never a
  // transient read_unavailable that a later tick would silently turn back into a retry.
  'pair_read_bound',
]);

const CHECKPOINT_KEYS = Object.freeze(['schemaVersion', 'owner', 'routeBinding', 'revision', 'source', 'baseEnd', 'tailFloor',
  'compatStart', 'firstTailNewline', 'acceptedEnd', 'history', 'append', 'nextLane', 'eof', 'evidence', 'coverage']);
const OWNER_KEYS = Object.freeze(['ctmSessionId', 'agentType', 'providerSessionId', 'processGeneration']);
const SOURCE_KEYS = Object.freeze(['pathKey', 'rootKey', 'dev', 'ino', 'size', 'mtimeMs', 'headAnchor', 'edgeAt', 'edgeAnchor', 'header']);
const HEADER_KEYS = Object.freeze(['checked', 'binding', 'end']);
const LANE_KEYS = Object.freeze(['low', 'high', 'searchBefore', 'rightEnd', 'pendingRecord', 'done', 'sawContext', 'gapMask', 'gapLow', 'gapHigh', 'terminals', 'terminalOverflow']);
const TERMINAL_KEYS = Object.freeze(['turnKey', 'start', 'end', 'outcome']);
const RANKED_KEYS = Object.freeze(['start', 'end', 'at', 'source', 'selectionKind']);
const CONTEXT_KEYS = Object.freeze(['start', 'end', 'at', 'turnKey', 'terminal', 'outcome', 'presentationEligible', 'clearThrough']);
const EOF_KEYS = Object.freeze(['start', 'end', 'valid']);
const EVIDENCE_KEYS = Object.freeze(['selection', 'completed', 'latestContext']);
const COVERAGE_KEYS = Object.freeze(['selection', 'completed', 'latestContext', 'workRemaining', 'waitingForAppend', 'blockedReason']);

const HEX64 = /^[0-9a-f]{64}$/;
const CONTENT_FENCE = /^([0-9a-f]{64}):([0-9]{1,20})$/;
// The owner contract in lib/coding-session-model-state.js bounds an identifier at 256 UTF-8 BYTES --
// measuring characters instead would reject a legal multi-byte id, and collapsing the bound would
// silently merge two distinct owners.
const MAX_ID_BYTES = 256;

function sha256Hex(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
// The scan phase stops this far below the ledger limit: the reserve below it is what always keeps the
// post-read identity proof affordable, so an exhausted read budget degrades the answer to a partial
// one rather than preventing publication of a page that was already read safely.
const scanCeiling = (ledger) => ledger.limit - ledger.reserve;
function pathDigest(value) { return sha256Hex(`path:${String(value == null ? '' : value)}`); }
function rootDigest(value) { return sha256Hex(`root:${String(value == null ? '' : value)}`); }
function turnKeyOf(turnId) { return sha256Hex(`turn:${String(turnId == null ? '' : turnId)}`); }

function isOffset(value) { return Number.isSafeInteger(value) && value >= 0; }
function isHex64(value) { return typeof value === 'string' && HEX64.test(value); }
// G2-9: the canonical owner contract TRIMS before measuring, so an untrimmed string is not the id it
// claims to be (two owners would hash differently and compare as different sessions).
function isBoundedId(value) {
  return typeof value === 'string' && value.length > 0 && value === value.trim()
    && Buffer.byteLength(value, 'utf8') <= MAX_ID_BYTES && !value.includes('<synthetic>');
}
// A transcript PATH is not a bounded identifier: it carries the caller's home directory and the whole
// session layout. It is still bounded, just far more generously than an owner field.
function isPathString(value) { return typeof value === 'string' && value.length > 0 && value.length <= 4096; }
function isFiniteMs(value) { return typeof value === 'number' && Number.isFinite(value) && value >= 0; }
function withinSource(value, size) { return value === null || (isOffset(value) && value <= size); }
function inRange(value, low, high) { return isOffset(value) && value >= low && value <= high; }

function exactKeys(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const own = Object.keys(value);
  if (own.length !== keys.length) return false;
  for (const key of keys) if (!Object.hasOwn(value, key)) return false;
  return true;
}

function sameOwnerTuple(a, b) {
  return !!a && !!b && a.ctmSessionId === b.ctmSessionId && a.agentType === b.agentType &&
    a.providerSessionId === b.providerSessionId && a.processGeneration === b.processGeneration;
}

function normalizeOwnerTuple(value) {
  if (!exactKeys(value, OWNER_KEYS)) return null;
  const out = {
    ctmSessionId: value.ctmSessionId, agentType: value.agentType,
    providerSessionId: value.providerSessionId, processGeneration: value.processGeneration,
  };
  if (!isBoundedId(out.ctmSessionId) || !isBoundedId(out.providerSessionId)) return null;
  if (!['claude', 'codex'].includes(out.agentType)) return null;
  if (!Number.isSafeInteger(out.processGeneration) || out.processGeneration < 0) return null;
  return out;
}

function normalizeTerminal(value, laneLow, laneHigh) {
  if (!exactKeys(value, TERMINAL_KEYS)) return null;
  if (!isHex64(value.turnKey) || !isOffset(value.start) || !isOffset(value.end) || value.end < value.start) return null;
  // A marker outside its own lane describes a record this lane never read.
  if (!inRange(value.start, laneLow, laneHigh) || !inRange(value.end, laneLow, laneHigh)) return null;
  // Normal record refs are bounded; a marker is a normal record.
  if (value.end - value.start > RECORD_CAP_BYTES) return null;
  if (!TERMINAL_OUTCOMES.includes(value.outcome)) return null;
  return { turnKey: value.turnKey, start: value.start, end: value.end, outcome: value.outcome };
}

/*
 * A RankedRef is a RANK receipt, not an emitted value: it names the record the winner came from and how
 * strong that winner is. The completed slot may therefore hold a NON-CONCRETE winner -- a newer lateral
 * alias/policy assistant turn is a deliberate suppression barrier -- as long as it stays a rank: only a
 * concrete ref counts as completed coverage (see coverage.completed below).
 */
function normalizeRankedRef(value, sourceSize, slot, agentType) {
  if (value === null) return null;
  if (!exactKeys(value, RANKED_KEYS)) return null;
  if (!isOffset(value.start) || !isOffset(value.end) || value.end < value.start) return null;
  if (value.end - value.start > RECORD_CAP_BYTES) return null;
  if (!withinSource(value.end, sourceSize)) return null;
  if (!isFiniteMs(value.at)) return null;
  if (!SCAN_SOURCES.includes(value.source)) return null;
  const provider = PROVIDER_SOURCES[agentType];
  const allowed = provider ? provider[slot] : null;
  if (!allowed || !allowed.includes(value.source)) return null;
  // A rank always knows how strong it is: an unknown kind is not a barrier we can reason about.
  if (!SELECTION_KINDS.includes(value.selectionKind)) return null;
  if (value.start > value.end) return null;
  return { start: value.start, end: value.end, at: value.at, source: value.source, selectionKind: value.selectionKind };
}

function normalizeContextRef(value, sourceSize, acceptedEnd = null) {
  if (value === null) return null;
  if (!exactKeys(value, CONTEXT_KEYS)) return null;
  if (!isOffset(value.start) || !isOffset(value.end) || value.end < value.start) return null;
  if (value.end - value.start > RECORD_CAP_BYTES) return null;
  if (!withinSource(value.end, sourceSize)) return null;
  if (!isFiniteMs(value.at)) return null;
  if (value.turnKey !== null && !isHex64(value.turnKey)) return null;
  const terminal = value.terminal === null ? null : normalizeTerminal(value.terminal, 0, sourceSize);
  if (value.terminal !== null && terminal === null) return null;
  if (!CONTEXT_OUTCOMES.includes(value.outcome)) return null;
  if (typeof value.presentationEligible !== 'boolean') return null;
  /*
   * gen6 (lead-approved schema): `clearThrough` is the DURABLE cross-interval bridge receipt -- bytes from
   * this context's end through that offset were evaluated contiguously, with no unparsed gap and no
   * intervening context. It is nullable, and null is a FIRST-CLASS state: a context discovered inside an
   * unfinished append interval lies above `acceptedEnd` and cannot yet have the proof. Its LOCAL pair (an
   * actually read, gap-free context -> terminal span) stays valid on its own; the proof governs only the
   * cross-append join.
   */
  let clearThrough = null;
  if (value.clearThrough !== null) {
    if (!isOffset(value.clearThrough)) return null;
    if (value.clearThrough < value.end || value.clearThrough > sourceSize) return null;
    if (acceptedEnd !== null && acceptedEnd !== undefined && value.clearThrough > acceptedEnd) return null;
    clearThrough = value.clearThrough;
  }
  if (terminal) {
    // A stored pairing must actually pair: same turn, and the terminal lies AFTER the context it
    // completes. A context with no turn key can never have a matched terminal.
    if (value.turnKey === null || terminal.turnKey !== value.turnKey) return null;
    if (terminal.start < value.end) return null;
  }
  if (value.outcome === 'completed' && !terminal) return null;
  if (terminal && value.outcome !== terminal.outcome) return null;
  return { start: value.start, end: value.end, at: value.at, turnKey: value.turnKey, terminal,
    outcome: value.outcome, presentationEligible: value.presentationEligible, clearThrough };
}

function normalizeLane(value, ceiling) {
  if (!exactKeys(value, LANE_KEYS)) return null;
  if (!isOffset(value.low) || !isOffset(value.high) || !isOffset(value.searchBefore) || !isOffset(value.rightEnd)) return null;
  if (!(value.low <= value.searchBefore && value.searchBefore <= value.rightEnd && value.rightEnd <= value.high)) return null;
  if (value.high > ceiling) return null;
  let pendingRecord = null;
  if (value.pendingRecord !== null) {
    if (!exactKeys(value.pendingRecord, ['start', 'end'])) return null;
    if (!isOffset(value.pendingRecord.start) || !isOffset(value.pendingRecord.end)) return null;
    if (value.pendingRecord.end < value.pendingRecord.start) return null;
    // A pending range is a discovered RECORD inside this lane, and it is bounded by the record cap.
    if (!inRange(value.pendingRecord.start, value.low, value.high)) return null;
    if (!inRange(value.pendingRecord.end, value.low, value.high)) return null;
    if (value.pendingRecord.end - value.pendingRecord.start > RECORD_CAP_BYTES) return null;
    pendingRecord = { start: value.pendingRecord.start, end: value.pendingRecord.end };
  }
  if (typeof value.done !== 'boolean' || typeof value.sawContext !== 'boolean') return null;
  /*
   * G2-7/G2-9: a pending record is work the lane still OWES, so it can never coexist with `done`, and
   * the cursors must agree about where that work starts. A lane that claims to be finished is parked at
   * its own floor.
   */
  if (value.done === true) {
    if (pendingRecord !== null) return null;
    if (value.searchBefore !== value.low || value.rightEnd !== value.low) return null;
  } else if (pendingRecord !== null && (value.searchBefore !== pendingRecord.start || value.rightEnd !== pendingRecord.start)) {
    return null;
  }
  if (!Number.isSafeInteger(value.gapMask) || value.gapMask < 0 || value.gapMask > 1023) return null;
  // A gap span is an ordered envelope inside the lane; a reversed one describes nothing.
  for (const key of ['gapLow', 'gapHigh']) {
    if (value[key] !== null && (!isOffset(value[key]) || !inRange(value[key], value.low, value.high))) return null;
  }
  if ((value.gapLow === null) !== (value.gapHigh === null)) return null;
  if (value.gapLow !== null && value.gapHigh < value.gapLow) return null;
  if (typeof value.terminalOverflow !== 'boolean') return null;
  // Overflow means "nothing is retained"; markers alongside it contradict the state.
  if (value.terminalOverflow === true && value.gapMask === 0) return null;
  if (value.terminalOverflow === true && Array.isArray(value.terminals) && value.terminals.length > 0) return null;
  if (!Array.isArray(value.terminals) || value.terminals.length > MAX_PENDING_TERMINALS) return null;
  const terminals = [];
  for (const entry of value.terminals) {
    const terminal = normalizeTerminal(entry, value.low, value.high);
    if (!terminal) return null;
    terminals.push(terminal);
  }
  // Distinct turn keys only: the overflow rule is exactly about distinct ids.
  if (new Set(terminals.map((terminal) => terminal.turnKey)).size !== terminals.length) return null;
  /*
   * G2-7: the sticky GAP.TERMINAL_OVERFLOW bit is HISTORY (health for the interval that overflowed);
   * only the WORKING lane.terminalOverflow forbids fresh markers, and a context boundary resets it. A
   * later clean interval may therefore retain markers underneath the sticky bit.
   */
  return { low: value.low, high: value.high, searchBefore: value.searchBefore, rightEnd: value.rightEnd, pendingRecord,
    done: value.done, sawContext: value.sawContext, gapMask: value.gapMask, gapLow: value.gapLow, gapHigh: value.gapHigh,
    terminals, terminalOverflow: value.terminalOverflow };
}

function normalizeCheckpointSource(value) {
  if (!exactKeys(value, SOURCE_KEYS)) return null;
  if (!isHex64(value.pathKey) || !isHex64(value.rootKey)) return null;
  // dev/ino kinds must MATCH: 'content' pairs with a sha256:size fence, an inode number pairs with an
  // inode number. A mixed pair describes no source that can be re-proved.
  if (value.dev === 'content') {
    if (typeof value.ino !== 'string') return null;
    const fence = CONTENT_FENCE.exec(value.ino);
    if (!fence) return null;
    // G2-9: the content fence IS the logical size. A fence whose size disagrees with source.size
    // describes a different file, so the remaining relations must not be believed either.
    if (!isOffset(value.size) || Number(fence[2]) !== value.size) return null;
  } else if (!isOffset(value.dev) || !isOffset(value.ino)) return null;
  if (!isOffset(value.size) || !isFiniteMs(value.mtimeMs)) return null;
  if (!isHex64(value.headAnchor) || !isHex64(value.edgeAnchor)) return null;
  // Every source-bound offset must lie inside the source it claims to describe -- and `edgeAt` is an
  // OFFSET, not an optional one: `withinSource` would accept a null (C7).
  if (!isOffset(value.edgeAt) || !withinSource(value.edgeAt, value.size)) return null;
  let header = null;
  if (value.header !== null) {
    if (!exactKeys(value.header, HEADER_KEYS) || value.header.checked !== true) return null;
    if (!isHex64(value.header.binding) || !isOffset(value.header.end)) return null;
    if (!withinSource(value.header.end, value.size)) return null;
    header = { checked: true, binding: value.header.binding, end: value.header.end };
  }
  return { pathKey: value.pathKey, rootKey: value.rootKey, dev: value.dev, ino: value.ino, size: value.size,
    mtimeMs: value.mtimeMs, headAnchor: value.headAnchor, edgeAt: value.edgeAt, edgeAnchor: value.edgeAnchor, header };
}

function normalizeCoverage(value) {
  if (!exactKeys(value, COVERAGE_KEYS)) return null;
  if (!COVERAGE_STATES.includes(value.selection) || !COVERAGE_STATES.includes(value.completed)) return null;
  if (!CONTEXT_COVERAGE_STATES.includes(value.latestContext)) return null;
  if (typeof value.workRemaining !== 'boolean' || typeof value.waitingForAppend !== 'boolean') return null;
  if (value.blockedReason !== null && !BLOCKED_REASONS.includes(value.blockedReason)) return null;
  return { selection: value.selection, completed: value.completed, latestContext: value.latestContext,
    workRemaining: value.workRemaining, waitingForAppend: value.waitingForAppend, blockedReason: value.blockedReason };
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

/*
 * gen5/C7: the ACKNOWLEDGEMENT transition, validated against the checkpoint MAIN ITSELF handed out --
 * never against a prior the worker claims. Each checkpoint is individually well-formed (that is what
 * normalizeModelScanCheckpoint proves); this second, purely relational check is what stops a cursor from
 * claiming a forward prefix it never covered, or from silently losing the contiguous endpoint it already
 * had:
 *
 *  - a RESET is any of: a different logical source identity (path/root/dev/ino/route), a SHRINK, or a
 *    change in the boundary anchors (an in-place rewrite of the fixed [0,4 KiB) / [baseEnd-256, baseEnd)
 *    windows). A reset re-derives its OWN well-founded geometry from the new source (`baseEnd` IS the
 *    new size) and may legitimately move the cursor backwards;
 *  - anything else is a CONTINUATION of the same bytes: the frontier is FIXED (`baseEnd` may not move, so
 *    a plain append cannot re-anchor the compatibility window), and the accepted endpoint is MONOTONE --
 *    it may only advance when the append interval that covers it is COMPLETE, and an unfinished interval
 *    may reach back at most one bounded record (the unterminated-EOF reopen);
 *  - the history cursor may not move backwards while the lower target stayed the same (a new `low` is how
 *    backfill opens a region, and it is the only thing that licenses re-reading bytes).
 *
 * Returns a frozen verdict, or null when the transition is not legitimate. It never mutates either input.
 */
function normalizeModelScanCheckpointTransition(previous, next) {
  const subject = next === undefined ? null : normalizeModelScanCheckpoint(next, null);
  if (!subject) return null;
  if (previous === null || previous === undefined) {
    // The FIRST page of a source: its frontier must be its own size (an initial scan cannot inherit a
    // frontier it never measured).
    if (subject.baseEnd !== subject.source.size) return null;
    return deepFreeze({ reset: true, first: true, revision: subject.revision });
  }
  const prior = normalizeModelScanCheckpoint(previous, null);
  if (!prior) return null;
  if (!sameOwnerTuple(prior.owner, subject.owner)) return null;
  if (!(subject.revision > prior.revision)) return null;
  const sameOrigin = prior.source.pathKey === subject.source.pathKey
    && prior.source.rootKey === subject.source.rootKey
    && prior.source.dev === subject.source.dev && prior.source.ino === subject.source.ino
    && prior.routeBinding === subject.routeBinding;
  const anchorsChanged = prior.source.headAnchor !== subject.source.headAnchor
    || prior.source.edgeAnchor !== subject.source.edgeAnchor || prior.source.edgeAt !== subject.source.edgeAt;
  const shrunk = subject.source.size < prior.source.size;
  /*
   * gen17 rule 1 (reproduced): the PRODUCER treats an EXACT same-size rewrite with a changed mtime as a
   * qualified reset (`same_size_mtime_changed`) and re-derives its geometry from the new bytes. The
   * validator only recognised identity/shrink/anchor changes, so it rejected the producer's own bounded
   * fresh cursor. A same-size + changed-mtime tick is therefore a reset TOO -- and only that: a plain
   * APPEND (size grew, mtime changed) is still an ordinary continuation, so there is no blanket
   * mtime-reset here.
   */
  const sameSizeMtimeReset = subject.source.size === prior.source.size && subject.source.mtimeMs !== prior.source.mtimeMs;
  if (!sameOrigin || shrunk || anchorsChanged || sameSizeMtimeReset) {
    // A reset is legitimate, but only as a FRESH geometry over the source it now describes.
    if (subject.baseEnd !== subject.source.size) return null;
    return deepFreeze({ reset: true, first: false, revision: subject.revision });
  }
  // Continuation of the same bytes.
  if (subject.baseEnd !== prior.baseEnd) return null;
  if (subject.source.size < prior.source.size) return null;
  if (subject.acceptedEnd < prior.acceptedEnd) return null;
  /*
   * gen6 rule 2: a NEW/COMPLETED append interval must TOUCH the private prior accepted endpoint -- a
   * `low` above it leaves an unread prefix gap and can never be a contiguous continuation. A `low` BELOW
   * it is legal only as (a) the very same already-pending lane, unchanged, or (b) the exact verified
   * EOF-reopen start the prior checkpoint recorded. An in-flight lane's low/high stay FIXED until it
   * completes.
   */
  const priorLane = prior.append;
  /*
   * gen11 (final gen10 review): dropping a PRIOR UNFINISHED lane is not a legal transition -- only a
   * validated source reset (which returns above) may discard it. A COMPLETED prior lane may of course be
   * followed by no lane at all.
   */
  if (!subject.append && priorLane && priorLane.done !== true) return null;
  if (subject.append) {
    if (subject.append.low > prior.acceptedEnd) return null;
    if (subject.append.low < prior.acceptedEnd) {
      const samePendingLane = !!priorLane && priorLane.done !== true && subject.append.low === priorLane.low;
      const eofReopen = !!prior.eof && prior.eof.start !== null && subject.append.low === prior.eof.start;
      /*
       * gen15 rule 1 (brokered heavy-transition probe cp3 -> cp4): a COMPLETED lane may be RETAINED
       * VERBATIM while its owed join is still pending. Identical low/high plus an UNCHANGED accepted
       * endpoint grant no new prefix authority, which is exactly why this is allowed -- while a lane that
       * reaches back over unread bytes, or one that moves, still is not.
       */
      const retainedCompletedLane = !!priorLane && priorLane.done === true
        && subject.append.low === priorLane.low && subject.append.high === priorLane.high
        && subject.acceptedEnd === prior.acceptedEnd;
      if (!samePendingLane && !eofReopen && !retainedCompletedLane) return null;
    }
    if (priorLane && priorLane.done !== true
        && (subject.append.low !== priorLane.low || subject.append.high !== priorLane.high)) return null;
  }
  if (!subject.append) {
    if (subject.acceptedEnd !== prior.acceptedEnd) return null;
  } else if (subject.append.done === true) {
    if (subject.acceptedEnd !== subject.append.high) return null;
  } else if (subject.acceptedEnd !== prior.acceptedEnd) {
    // An UNFINISHED interval scans backwards: its cursor proves [cursor, high), never the unread
    // [low, cursor) prefix, so the accepted endpoint must stay exactly where it was.
    return null;
  }
  /*
   * The bridge receipt may only move FORWARD for the SAME context ref, and never beyond the accepted
   * endpoint. A new context legitimately starts its own proof (null, or its own clean interval), which is
   * why this is keyed on identity rather than applied to every transition.
   */
  const priorContext = prior.evidence.latestContext;
  const nextContext = subject.evidence.latestContext;
  if (priorContext && nextContext && priorContext.start === nextContext.start && priorContext.end === nextContext.end
      && priorContext.turnKey === nextContext.turnKey) {
    const before = priorContext.clearThrough === null ? -1 : priorContext.clearThrough;
    const after = nextContext.clearThrough === null ? -1 : nextContext.clearThrough;
    if (after < before) return null;
    if (after > subject.acceptedEnd) return null;
    /*
     * gen7: an ADVANCE may not come from nowhere. It is licensed only by an actually covered adjacent
     * interval: either the append lane completed gap-free, or the history lane's own walk already passed
     * the previous proof endpoint. A jump with neither is a manufactured prefix and is refused.
     */
    if (after > before) {
      const append = subject.append;
      /*
       * gen10: bound an advance to the interval that can actually license it, and never confuse the prior
       * ACCEPTED ENDPOINT with the prior CONTEXT PROOF (`before`). The brokered transition probe forged
       * exactly this: a context whose proof jumped from 370 to the new acceptedEnd 487 while [370,381) held
       * an unparsed record, licensed by "the current append lane is clean" alone.
       *
       * Append path: the lane must be COMPLETE and gap-free, the advance may not pass its high endpoint,
       * and the OLD proof must already reach its start (`before >= append.low`). The single exception is
       * the null-partial bootstrap: a context with NO proof that explicitly lies INSIDE the accepted lane
       * may certify that lane once it is complete.
       */
      const contextInsideLane = !!append && nextContext.start >= append.low;
      const appendCovered = !!append && append.done === true && append.gapMask === 0
        && after <= append.high
        && (before >= append.low || (before < 0 && contextInsideLane));
      /*
       * History path: `history.done`/cursor never prove anything PAST the history lane's own high endpoint,
       * so the advance must stay inside it and the lane must have walked the WHOLE proof span
       * [before, after) with no recorded gap straddling it.
       */
      const spanStart = before >= 0 ? before : nextContext.start;
      const gapStraddles = subject.history.gapLow !== null && subject.history.gapHigh !== null
        && subject.history.gapLow < after && subject.history.gapHigh > spanStart;
      const historyCovered = before >= 0 && !gapStraddles
        && after <= subject.history.high && subject.history.searchBefore <= before;
      if (!appendCovered && !historyCovered) return null;
    }
  }
  if (subject.history.low >= prior.history.low && subject.history.searchBefore > prior.history.searchBefore) return null;
  return deepFreeze({ reset: false, first: false, revision: subject.revision });
}

/*
 * Criterion 1/15: the ONE checkpoint decoder. It is total (never throws), exact (the published key set
 * only -- an unknown key is a malformed checkpoint, not something to ignore), and it refuses rather than
 * coerces: an unsafe offset, an unknown enum value, an out-of-order lane or an over-budget serialization
 * yields null, and the caller starts a fresh scan instead of inheriting half a cursor.
 */
function normalizeModelScanCheckpoint(value, owner) {
  if (!exactKeys(value, CHECKPOINT_KEYS)) return null;
  if (value.schemaVersion !== SCHEMA_VERSION) return null;
  const normalizedOwner = normalizeOwnerTuple(value.owner);
  if (!normalizedOwner) return null;
  if (owner !== undefined && owner !== null && !sameOwnerTuple(normalizedOwner, owner)) return null;
  const agentType = normalizedOwner.agentType;
  if (!isHex64(value.routeBinding)) return null;
  // A revision that cannot be incremented is not continuation authority.
  if (!Number.isSafeInteger(value.revision) || value.revision < 1 || value.revision === Number.MAX_SAFE_INTEGER) return null;
  const source = normalizeCheckpointSource(value.source);
  if (!source) return null;
  if (!isOffset(value.baseEnd) || !isOffset(value.tailFloor) || !isOffset(value.acceptedEnd)) return null;
  if (value.tailFloor !== Math.max(0, value.baseEnd - ORIGINAL_TAIL_BYTES)) return null;
  if (source.size < value.baseEnd) return null;
  if (!withinSource(value.acceptedEnd, source.size)) return null;
  if (value.compatStart !== null && !isOffset(value.compatStart)) return null;
  if (value.compatStart !== null && value.compatStart > value.baseEnd) return null;
  // The compatibility window is a relation, not two independent offsets: compatStart is the byte after
  // the first delimiter at/after tailFloor, and nothing may sit below tailFloor.
  if (value.compatStart !== null && value.compatStart < value.tailFloor) return null;
  if (value.firstTailNewline !== null) {
    if (!isOffset(value.firstTailNewline) || value.firstTailNewline < value.tailFloor || value.firstTailNewline >= value.baseEnd) return null;
    if (value.compatStart !== value.firstTailNewline + 1) return null;
  }
  const history = normalizeLane(value.history, source.size);
  if (!history) return null;
  if (history.high !== value.baseEnd) return null;
  let append = null;
  if (value.append !== null) {
    append = normalizeLane(value.append, source.size);
    if (!append) return null;
    if (append.high < value.baseEnd) return null;
    // The append interval starts at (or above) the fixed history frontier; it can reopen an
    // unterminated record just below it, and nothing further back.
    if (append.low < value.baseEnd - RECORD_CAP_BYTES) return null;
    if (append.high > source.size) return null;
  }
  /*
   * G2-9: acceptedEnd is "the highest CONTIGUOUS processed append endpoint", so it is a relation with
   * the lanes rather than a loose bound. With no append interval the contiguous prefix is exactly the
   * fixed frontier; with one it may never sit below the interval it describes, and a finished interval
   * is accepted through its own high endpoint.
   */
  if (append === null) {
    // The contiguous endpoint may sit ABOVE the fixed frontier once an append interval has been accepted;
    // it can never sit below it. (The transition checker owns monotonicity across ticks.)
    if (value.acceptedEnd < value.baseEnd) return null;
  } else {
    if (value.acceptedEnd < append.low || value.acceptedEnd > append.high) return null;
    if (append.done === true && value.acceptedEnd !== append.high) return null;
  }
  if (!['history', 'append'].includes(value.nextLane)) return null;
  if (value.nextLane === 'append' && !append) return null;
  let eof = null;
  if (value.eof !== null) {
    if (!exactKeys(value.eof, EOF_KEYS)) return null;
    if (value.eof.start !== null && !isOffset(value.eof.start)) return null;
    if (!isOffset(value.eof.end) || typeof value.eof.valid !== 'boolean') return null;
    if (value.eof.start !== null && value.eof.start > value.eof.end) return null;
    if (!withinSource(value.eof.end, source.size) || !withinSource(value.eof.start, source.size)) return null;
    eof = { start: value.eof.start, end: value.eof.end, valid: value.eof.valid };
  }
  if (!exactKeys(value.evidence, EVIDENCE_KEYS)) return null;
  const selection = normalizeRankedRef(value.evidence.selection, source.size, 'selection', agentType);
  const completed = normalizeRankedRef(value.evidence.completed, source.size, 'completed', agentType);
  // The bridge receipt is bounded by the checkpoint's OWN accepted endpoint (gen6 rule 1).
  const latestContext = normalizeContextRef(value.evidence.latestContext, source.size, value.acceptedEnd);
  const refs = { selection, completed, latestContext };
  for (const key of EVIDENCE_KEYS) if (value.evidence[key] !== null && refs[key] === null) return null;
  const coverage = normalizeCoverage(value.coverage);
  if (!coverage) return null;
  const terminalCount = history.terminals.length + (append ? append.terminals.length : 0);
  if (terminalCount > MAX_TERMINALS_TOTAL) return null;
  /*
   * G2-9: coverage, refs and lanes are one relation. A facet is `found` only against a ref that proves
   * it; a COMPLETED facet is found only against a CONCRETE ref (a lateral alias is a barrier, not a
   * served model); `absent` is only claimable at a proved BOF; and `workRemaining: false` without a
   * blocked reason would be a claim of exhaustive work.
   */
  const bofAbsence = history.done === true && history.low === 0;
  if (coverage.selection === 'found' && !selection) return null;
  if (coverage.selection === 'absent' && (selection || !bofAbsence)) return null;
  if (coverage.selection === 'gap' && selection) return null;
  if (coverage.completed === 'found' && !(completed && completed.selectionKind === 'concrete')) return null;
  if (coverage.completed === 'absent' && (completed || !bofAbsence)) return null;
  if (coverage.completed === 'gap' && completed) return null;
  if (agentType === 'claude' && coverage.latestContext !== 'not_applicable') return null;
  if (agentType === 'codex' && coverage.latestContext === 'not_applicable') return null;
  if (coverage.latestContext === 'found' && !latestContext) return null;
  if (coverage.latestContext === 'absent' && (latestContext || !bofAbsence)) return null;
  if (coverage.waitingForAppend === true && !(eof && eof.valid === false)) return null;
  /*
   * gen6 rule 2: evidence presence is not interval completion. An UNFINISHED append interval is runnable
   * work by definition, so `workRemaining: false` may not be claimed for it merely because the facets were
   * found (an explicit blocked reason is the honest alternative).
   */
  if (coverage.workRemaining === false && coverage.blockedReason === null && append !== null && append.done !== true) return null;
  const facetsProven = !!selection && !!completed && completed.selectionKind === 'concrete'
    && (agentType !== 'codex' || !!latestContext);
  if (coverage.workRemaining === false && coverage.blockedReason === null && !facetsProven && !bofAbsence) return null;
  const checkpoint = { schemaVersion: SCHEMA_VERSION, owner: normalizedOwner, routeBinding: value.routeBinding,
    revision: value.revision, source, baseEnd: value.baseEnd, tailFloor: value.tailFloor, compatStart: value.compatStart,
    firstTailNewline: value.firstTailNewline, acceptedEnd: value.acceptedEnd, history, append, nextLane: value.nextLane,
    eof, evidence: { selection, completed, latestContext }, coverage };
  if (Buffer.byteLength(JSON.stringify(checkpoint), 'utf8') > CHECKPOINT_MAX_BYTES) return null;
  return deepFreeze(checkpoint);
}

module.exports = {
  SCHEMA_VERSION, TICK_BUDGET_BYTES, RECORD_CAP_BYTES, SEARCH_BLOCK_BYTES, MAX_PARSED_RECORDS, MAX_ITERATIONS,
  ORIGINAL_TAIL_BYTES, CHECKPOINT_MAX_BYTES, SLICE_BYTES, MAX_PENDING_TERMINALS, MAX_TERMINALS_TOTAL,
  HEAD_ANCHOR_BYTES, EDGE_ANCHOR_BYTES, POST_PROOF_RESERVE_BYTES, ARCHIVE_LIMITS, GAP, SCAN_SOURCES,
  PROVIDER_SOURCES, SELECTION_KINDS, TERMINAL_OUTCOMES, CONTEXT_OUTCOMES, COVERAGE_STATES,
  CONTEXT_COVERAGE_STATES, BLOCKED_REASONS, MAX_ID_BYTES,
  sha256Hex, pathDigest, rootDigest, turnKeyOf, scanCeiling, CONTENT_FENCE,
  isOffset, isHex64, isBoundedId, isPathString, isFiniteMs, withinSource, inRange, exactKeys,
  sameOwnerTuple, normalizeOwnerTuple, normalizeRankedRef, normalizeContextRef, normalizeLane,
  normalizeCheckpointSource, normalizeCoverage, normalizeModelScanCheckpoint, deepFreeze,
  normalizeModelScanCheckpointTransition,
};
