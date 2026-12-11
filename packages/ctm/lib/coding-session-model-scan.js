'use strict';

/*
 * Bounded native transcript evidence recovery.
 *
 * The read-pool collector used to answer "what model is this session on?" by reading a FIXED
 * 512 KiB suffix of the provider transcript and then discarding the bytes before the first newline
 * in it (jsonRows' leading-line exclusion). Two things were invisible to it and could not be told
 * apart from a complete answer:
 *
 *   - a facet (a Claude identity attachment, a Codex thread-settings event) older than the window;
 *   - a single record larger than the window, which silently swallowed everything the window held.
 *
 * This module replaces the window with a CHECKPOINTED, bounded, reverse JSONL scan:
 *
 *   - the scan is charged against ONE 2 MiB logical-byte ledger per item/tick, which covers the
 *     Codex header read, delimiter searches, record rereads and the identity probes alike;
 *   - every offset that survives the tick is a bounded numeric cursor inside a validated checkpoint
 *     (16 KiB serialized, escaping included) that carries NO record text, NO prompt, NO tool body,
 *     NO environment and NO credential;
 *   - the checkpoint is bound to the exact owner tuple AND to the source identity (dev/ino, or an
 *     archive content fence), so a replaced, retargeted, shrunk or same-size-rewritten file can
 *     never inherit another file's progress;
 *   - the ORIGINAL 512 KiB compatibility window is evaluated FIRST, exactly as jsonRows saw it, and
 *     coverage is only extended backwards while a required facet is still missing.
 *
 * Provider semantics are NOT re-implemented here. Every record is reduced through the same narrow
 * helpers lib/coding-session-model-adapters.js uses, so a recovered winner is byte-identical to the
 * winner the old whole-tail read produced -- the only difference is which offsets the records came
 * from.
 */

const crypto = require('node:crypto');
const transcriptSource = require('./transcript-source');
const {
  laterRank,
  claudeIdentityCandidate, claudeTurnCandidate, claudeIdentityObservations, claudeTurnObservations,
  claudeTurnFailureCandidate, claudeTurnFailureObservations,
  codexSettingsCandidate, codexSettingsObservations, codexTurnContextCandidate, codexTerminalCandidate,
  codexTurnObservations,
} = require('./coding-session-model-adapters');
/*
 * The checkpoint SCHEMA, the resource constants and
 * the closed decoder live in ONE pure leaf module (no fs, no transcript I/O, no database). The scanner
 * re-exports the decoder so its published API is unchanged, and there is exactly one copy of every
 * limit -- a second copy would drift.
 */
const {
  SCHEMA_VERSION, TICK_BUDGET_BYTES, RECORD_CAP_BYTES, SEARCH_BLOCK_BYTES, MAX_PARSED_RECORDS, MAX_ITERATIONS,
  ORIGINAL_TAIL_BYTES, CHECKPOINT_MAX_BYTES, MAX_PENDING_TERMINALS, MAX_TERMINALS_TOTAL, HEAD_ANCHOR_BYTES,
  EDGE_ANCHOR_BYTES, POST_PROOF_RESERVE_BYTES, ARCHIVE_LIMITS, GAP, SCAN_SOURCES, SELECTION_KINDS, MAX_ID_BYTES,
  sha256Hex, pathDigest, rootDigest, turnKeyOf, isOffset, isPathString, isFiniteMs, normalizeOwnerTuple,
  scanCeiling, CONTENT_FENCE,
  normalizeModelScanCheckpoint,
} = require('./coding-session-model-scan-checkpoint');
/*
 * The contextual PROOF / REREAD / JOIN / MATERIALIZATION helpers live in one cohesive module (the
 * scanner had grown past its 1500-line cap). The helper performs NO I/O of its own: every byte it inspects
 * arrives through the injected `read` callback, and every constant it uses comes from the checkpoint leaf.
 */
const {
  FATAL_UTF8, decodeStrictUtf8, refKeyOf, boundRetained, joinWorkPending, rereadContext, readParsedRange,
  contextProofAtDelivery, advanceContextProof, joinAppendedCompletion, materializeTurnContext, turnContextFrom,
} = require('./coding-session-model-scan-proof');

function errorFields(error, fallback = 'READ_ERROR') {
  const code = typeof error?.code === 'string' && error.code.length <= 64 ? error.code : fallback;
  return { errorCode: code, error: 'Provider model data could not be read' };
}

function emptyLane(low, high) {
  return { low, high, searchBefore: high, rightEnd: high, pendingRecord: null, done: false,
    sawContext: false, gapMask: 0, gapLow: null, gapHigh: null, terminals: [], terminalOverflow: false };
}

function emptyEvidence() { return { selection: null, completed: null, latestContext: null }; }
function acknowledgedOf(inherited) { return inherited ? inherited.evidence : emptyEvidence(); }

// A rejected header publishes nothing and acknowledges no cursor.
function headerRefusal(state) {
  return { observations: [], turnContext: null, checkpoint: null, inputRevision: state.requestRevision,
    sourceRevision: null, partial: true,
    coverage: { selection: 'gap', completed: 'gap', latestContext: 'gap', workRemaining: false,
      waitingForAppend: false, blockedReason: 'read_unavailable' },
    nativeSettingsAcknowledged: false, sawContext: false, headerRejected: state.headerRejectedCode,
    diagnostics: state.diagnostics };
}

/*
 * A facet is PROVEN when a ref exists for it -- this tick's winner or the one the previous tick
 * acknowledged -- and, for the completed slot, when that ref is actually emittable. A ref is a rank
 * receipt, so a non-concrete winner suppresses weaker older candidates without ever being reported as
 * a completed turn.
 */
function selectionRefOf(state, acknowledged) { return refFromCandidate(state.selection) || acknowledged.selection; }
function completedRefOf(state, acknowledged) { return refFromCandidate(state.completed) || acknowledged.completed; }

function allRequiredFacetsProven(state, acknowledged, agentType) {
  const selection = selectionRefOf(state, acknowledged);
  const completed = completedRefOf(state, acknowledged);
  if (!selection || !completed || !refYieldsObservation(completed)) return false;
  if (agentType === 'codex' && !(state.latestContext || acknowledged.latestContext)) return false;
  return true;
}

// routeBinding hashes the optional route-owner metadata, so no raw route string is
// ever repeated into a checkpoint.
function routeBindingOf(owner) {
  // The route fields are owner identifiers, so they get the owner bound (256 UTF-8 bytes). A tighter
  // bound would collapse two DIFFERENT legal route bindings onto the same digest, which would let one
  // route's checkpoint be inherited by another.
  const fields = ['profileFingerprint', 'factsRevision', 'routeId'].map((key) => {
    const value = owner?.[key];
    return typeof value === 'string' && Buffer.byteLength(value, 'utf8') <= MAX_ID_BYTES ? value : null;
  });
  return sha256Hex(`route:${JSON.stringify(fields)}`);
}

// Ranking a ref: a ref is a scan/rank receipt, so (timestamp, absolute offset) is exactly the
// (timestamp, index) ordering the provider decoders use -- an acknowledged winner still suppresses a
// weaker older candidate on a later tick.
// The rank carries the REF it came from, so an invalidation can find the acknowledged receipt it
// must drop. Without the ref, `invalidateRefsAt` had nothing to compare and a reopened range silently
// kept the old winner.
function rankFromRef(ref) { return ref ? { at: ref.at, index: ref.start, fromRef: true, ref } : null; }

function refFromCandidate(candidate) {
  if (!candidate) return null;
  const source = candidate.source || null;
  if (!source || !SCAN_SOURCES.includes(source)) return null;
  const selectionKind = candidate.klass ? candidate.klass.selectionKind : 'concrete';
  return { start: candidate.start, end: candidate.end, at: candidate.at, source,
    selectionKind: SELECTION_KINDS.includes(selectionKind) ? selectionKind : null };
}

// A ref is a rank, NOT proof a value was emitted: only a concrete winner ever becomes an observation.
function refYieldsObservation(ref) { return !!ref && ref.selectionKind === 'concrete'; }

/*
 * One strict UTF-8 decoder for every COMPLETE candidate range this module decodes (record bodies,
 * the Codex header line and the bounded rereads). A split multibyte sequence at EOF is not a decode
 * failure to "repair" -- it is unfinished data, and the caller keeps it pending for the next append.
 */
/**
 * The scanner entry point. Pure with respect to the process -- no database
 * initialization, no ambient cache, no main-loop state -- so it runs inside the read-pool worker and
 * can be driven directly by a unit test. `normalizeModelScanCheckpoint` is exported alongside it.
 */
function scanNativeModelEvidence(params = {}) {
  const owner = params.owner;
  const agentType = params.agentType;
  const file = params.file;
  const unsupported = () => ({ observations: [], turnContext: null, checkpoint: null, inputRevision: null,
    sourceRevision: null, partial: true, coverage: null, nativeSettingsAcknowledged: false, sawContext: false,
    diagnostics: [{ source: 'native-scan', code: 'SCAN_UNSUPPORTED', message: 'unsupported scan request' }] });
  if (!isPathString(file) || !['claude', 'codex'].includes(agentType) || !owner
      || !normalizeOwnerTuple({ ctmSessionId: owner.ctmSessionId, agentType: owner.agentType,
        providerSessionId: owner.providerSessionId, processGeneration: owner.processGeneration })) return unsupported();
  const supplied = params.checkpoint;
  const prior = supplied == null ? null : normalizeModelScanCheckpoint(supplied, {
    ctmSessionId: owner.ctmSessionId, agentType: owner.agentType,
    providerSessionId: owner.providerSessionId, processGeneration: owner.processGeneration,
  });
  const priorInvalid = supplied != null && prior === null;
  const readOptions = params.transcriptSourceOptions && typeof params.transcriptSourceOptions === 'object'
    ? params.transcriptSourceOptions : {};
  let ops;
  // The fixed 4 MiB archive policy OVERRIDES caller options -- a caller cannot widen
  // (or narrow) the frame admission budget this scanner promises.
  try { ops = transcriptSource.createTranscriptFileOps({ ...readOptions, ...ARCHIVE_LIMITS }); }
  catch (error) {
    // This refusal echoes the ORIGINAL numeric-or-null token too, so main's `===` comparison
    // against the revision it issued can never be satisfied by a stringified token.
    return { ...unsupported(), inputRevision: prior ? prior.revision : null,
      diagnostics: [{ source: 'native-scan', ...errorFields(error) }] };
  }
  /*
   * The descriptor AND the stat it was pinned with are ONE handoff.
   *
   * The previous revision created `holder = {fd}` here, kept `stat` in a local and passed it as a
   * top-level run field, while runScan read `run.holder.stat` -- which was `undefined`, so EVERY
   * supported scan threw before reading a byte and the outer catch returned an empty read-error shape.
   *
   * runScan may RE-PIN this descriptor (a reset must read the NEW source, never the descriptor
   * opened on the old one), so both the fd and its captured stat live in the holder and are replaced
   * together; `read`, `readProof` and the post-read proof all dereference `holder.fd`, so the handles
   * cannot drift apart.
   */
  const holder = { fd: null, stat: null };
  try {
    holder.fd = ops.openSync(file);
    holder.stat = ops.fstatSync(holder.fd);
    /*
     * The ledger carries a RESERVE. The scan phase may not spend the last
     * POST_PROOF_RESERVE_BYTES, so an exhausted read budget can never leave the post-read identity
     * proof unaffordable -- exhausting the budget degrades the answer to a partial one, it does not
     * prevent publication of a page that was already read safely.
     */
    const ledger = { limit: TICK_BUDGET_BYTES, spent: 0, reserve: POST_PROOF_RESERVE_BYTES,
      refusalCode: null, refusalKind: null, refusalTerminal: false };
    const read = (start, end) => {
      const length = end - start;
      if (!isOffset(start) || !isOffset(end) || length < 0) return { ok: false, reason: 'io' };
      if (length === 0) return { ok: true, buffer: Buffer.alloc(0) };
      if (ledger.spent + length > ledger.limit) return { ok: false, reason: 'budget' };
      ledger.spent += length;
      const buffer = Buffer.allocUnsafe(length);
      let offset = 0;
      try {
        while (offset < length) {
          const count = ops.readSync(holder.fd, buffer, offset, length - offset, start + offset);
          if (!Number.isInteger(count) || count <= 0) break;
          offset += count;
        }
      } catch (error) {
        /*
         * A thrown read is classified by the SOURCE'S OWN typed verdict, never by how many
         * bytes this request happened to read before it (`ledger.spent`) or by the requested length --
         * neither of those is evidence about the frame. The source annotates every budget refusal with
         * `archiveBudgetKind` plus `retryableWithFreshLedger`, so:
         *  - a TYPED refusal that a fresh fixed ledger would NOT admit (per-frame cap, unknown-length
         *    denial, or a single frame over the aggregate caps by itself) is the frame being inadmissible:
         *    terminal for this source identity, never decoded again on every ordinary probe;
         *  - a TYPED refusal a fresh ledger WOULD admit is this request's cumulative union budget (e.g. a
         *    small header frame plus a body frame): runnable, with the cursor preserved for the next tick;
         *  - an UNTYPED ARCHIVE_* error, or anything else (EIO, EBADF, a vanished plain file), is NOT a
         *    proved terminal verdict and stays runnable.
         */
        const code = typeof error?.code === 'string' ? error.code : 'READ_REFUSED';
        const archive = code.startsWith('ARCHIVE_');
        const budgetKind = typeof error?.archiveBudgetKind === 'string' ? error.archiveBudgetKind : null;
        const typed = archive && budgetKind !== null;
        /*
         * Only an EXPLICIT `false` is a proved permanent refusal under the fixed policy. `true`
         * means a fresh ledger admits it (runnable), and `null`/absent means the source itself did not prove
         * fit or inadmissibility (unknown/transient) -- neither may be cached as a terminal frame verdict.
         */
        const provedPermanent = typed && error.retryableWithFreshLedger === false;
        ledger.refusalCode = code;
        ledger.refusalKind = budgetKind;
        ledger.refusalTerminal = ledger.refusalTerminal || provedPermanent;
        return { ok: false, reason: archive ? 'refused' : 'io', error };
      }
      if (offset !== length) return { ok: false, reason: 'io' };
      return { ok: true, buffer };
    };
    /*
     * The anchored receipts run against an EXPLICIT reserved slice of the same 2 MiB bound, not
     * by temporarily disabling it. A reset tick proves its anchors twice, so "it is always small" was an
     * assumption rather than a bound; the reserve is what the scan ceiling already holds back.
     */
    const proofLedger = { limit: POST_PROOF_RESERVE_BYTES, spent: 0 };
    const readProof = (start, end) => {
      const length = end - start;
      if (!isOffset(start) || !isOffset(end) || length < 0) return { ok: false, reason: 'io' };
      if (proofLedger.spent + length > proofLedger.limit) return { ok: false, reason: 'budget' };
      proofLedger.spent += length;
      return read(start, end);
    };
    return runScan({ owner, agentType, file, resumeId: typeof params.resumeId === 'string' ? params.resumeId : null,
      wantTurnContext: params.wantTurnContext === true, rootKey: params.rootKey, prior, priorInvalid,
      read, readProof, ledger, ops, holder, readOptions });
  } catch (error) {
    // Even the exceptional path echoes the ORIGINAL numeric-or-null token: main compares it with `===`
    // against the revision it issued, so a stringified "1" can never be acknowledged.
    return { ...unsupported(), inputRevision: prior ? prior.revision : null,
      diagnostics: [{ source: 'native-scan', ...errorFields(error) }] };
  } finally {
    if (holder.fd !== null) { try { ops.closeSync(holder.fd); } catch (error) { void error; } }
  }
}

function runScan(run) {
  const { owner, agentType, file, resumeId, prior, priorInvalid, read, readProof, ledger } = run;
  const diagnostics = [];
  const pathKey = pathDigest(file);
  const rootKey = rootDigest(typeof run.rootKey === 'string' ? run.rootKey : file);
  const routeBinding = routeBindingOf(owner);
  // The token main issued for THIS request. It is echoed back unchanged on EVERY outcome, including a
  // reset: a rotation must be acknowledgeable against the revision it was requested with, never
  // against "1" or null.
  const requestRevision = prior ? prior.revision : null;
  const fail = (code, message) => ({ observations: [], turnContext: null, checkpoint: null,
    inputRevision: requestRevision, sourceRevision: null, partial: true, coverage: null,
    nativeSettingsAcknowledged: false, sawContext: false, diagnostics: [...diagnostics, { source: 'native-scan', code, message }] });

  /*
   * -- identity, then geometry ------------------------------------------------------------------
   *
   * A shrink, a replacement, a same-size mtime change or a retargeted root/path RESETS
   * this checkpoint's own evidence/cursors. It never clears a durable fact -- that is the runtime's
   * state, and this module has no access to it.
   *
   * The ORDER matters: the pinned descriptor is inspected FIRST, and when it belongs to a different
   * source than the path now names, the descriptor is RE-PINNED before any frontier, window or anchor is
   * derived from it. Choosing baseEnd from the previous snapshot and then deciding to reset reads the
   * wrong bytes (or reads past a shrunk EOF) and can publish evidence for a file that is no longer there.
   */
  let { fd } = run.holder;
  let currentStat = run.holder.stat;
  let size = isOffset(currentStat.size) ? currentStat.size : 0;
  let dev = currentStat.dev === 'content' ? 'content' : (isOffset(currentStat.dev) ? currentStat.dev : null);
  let ino = typeof currentStat.ino === 'string' && CONTENT_FENCE.test(currentStat.ino) ? currentStat.ino : (isOffset(currentStat.ino) ? currentStat.ino : null);
  let mtimeMs = isFiniteMs(currentStat.mtimeMs) ? currentStat.mtimeMs : 0;
  let resetReason = null;
  const identityChanged = !!prior && (prior.source.pathKey !== pathKey || prior.source.rootKey !== rootKey
    || prior.source.dev !== dev || prior.source.ino !== ino || prior.routeBinding !== routeBinding);
  if (identityChanged) {
    // The descriptor in hand describes the PREVIOUS source: close it and pin the source the path names
    // NOW, so every following read, anchor and cursor provably belongs to the new bytes.
    try { run.ops.closeSync(fd); } catch (error) { void error; }
    fd = run.ops.openSync(file);
    run.holder.fd = fd;
    currentStat = run.ops.fstatSync(fd);
    run.holder.stat = currentStat;
    size = isOffset(currentStat.size) ? currentStat.size : 0;
    dev = currentStat.dev === 'content' ? 'content' : (isOffset(currentStat.dev) ? currentStat.dev : null);
    ino = typeof currentStat.ino === 'string' && CONTENT_FENCE.test(currentStat.ino) ? currentStat.ino : (isOffset(currentStat.ino) ? currentStat.ino : null);
    mtimeMs = isFiniteMs(currentStat.mtimeMs) ? currentStat.mtimeMs : 0;
    resetReason = 'identity_changed';
  } else if (prior && size < prior.source.size) {
    resetReason = 'source_shrank';
  } else if (prior && size === prior.source.size && mtimeMs !== prior.source.mtimeMs) {
    // A same-size rewrite that preserved mtime is caught by the identity fence above (dev/ino, or the
    // archive content hash); this branch is the same-size rewrite that did NOT preserve mtime.
    resetReason = 'same_size_mtime_changed';
  }
  if (priorInvalid) diagnostics.push({ source: 'native-scan', code: 'SCAN_CHECKPOINT_INVALID', message: 'native scan checkpoint was not accepted' });

  // baseEnd is the FIXED original snapshot frontier, chosen from the CURRENT source once the reset
  // decision is settled. It is then inherited, never recomputed from today's size, so a plain append
  // cannot silently move the compatibility window or the lane high endpoint.
  let baseEnd = prior && resetReason === null ? prior.baseEnd : size;
  let tailFloor = Math.max(0, baseEnd - ORIGINAL_TAIL_BYTES);
  let truncated = baseEnd > ORIGINAL_TAIL_BYTES;
  let inherited = resetReason === null ? prior : null;
  const stat = { size, dev, ino, mtimeMs };
  const state = { ledger, read, diagnostics, agentType, owner, resumeId, baseEnd, tailFloor, truncated,
    fileKey: file, rootKeyValue: typeof run.rootKey === 'string' ? run.rootKey : file,
    ops: run.ops, fd, readOptions: run.readOptions, stat,
    dev, ino, size, mtimeMs, headAnchor: null, nextRevision: prior ? prior.revision + 1 : 1,
    selection: null, completed: null, latestContext: null, latestContextPayload: null, turnContext: null,
    /*
     * `failure`/`failureRank` are the refused-turn slot's own pair. They mirror `completed`
     * EXCEPT that no checkpoint carries them: a failure is emitted only for a candidate FOUND this
     * tick, and it is compared against `completedRank` (this tick's winner or the acknowledged one) to
     * decide whether it is still open.
     */
    failure: null, failureRank: null,
    sawContext: false, reachedBof: false, backfill: false, records: 0, iterations: 0, gapReason: null, eof: null,
    windowEvaluated: false, windowStart: 0, archiveRefused: false,
    edgeAt: baseEnd, edgeAnchor: null };
  state.requestRevision = requestRevision;
  /*
   * The endpoint this tick may CERTIFY as contiguous. It is the accepted endpoint the previous tick
   * acknowledged (never `history.done`, which only ever described the history lane's own high). A context
   * found above it keeps `clearThrough: null` until its captured interval is fully accepted.
   */
  state.proofCeiling = inherited ? inherited.acceptedEnd : baseEnd;
  // A prior checkpoint that owed this join means the tick in hand starts by retrying it with a fresh ledger.
  state.joinAttemptedEarly = joinWorkPending(inherited);
  /*
   * A persisted `pair_read_bound` verdict is a REAL receipt. It is re-bound to the exact ref it
   * was proved for, so the next unchanged call retains the reason and the non-runnable coverage WITHOUT
   * re-reading the pair or the body -- and it is cleared only by a qualified source RESET (no inherited
   * checkpoint) or by an ACTUAL different latest-context ref (a new valid turn must recover).
   */
  const priorBound = !!inherited && inherited.coverage && inherited.coverage.workRemaining === false
    && inherited.coverage.blockedReason === 'pair_read_bound';
  const priorRef = inherited && inherited.evidence ? inherited.evidence.latestContext : null;
  state.boundRefKey = priorBound && priorRef ? refKeyOf(priorRef) : null;
  // An acknowledged ref is a RANK receipt. Carrying it in explicitly means a page that no longer
  // contains the fact still ranks against it (and still reports it as covered) without resynthesizing a
  // value from an offset -- and it is dropped the moment its own range is reopened.
  state.acknowledged = inherited ? { ...inherited.evidence } : emptyEvidence();
  state.selectionRank = rankFromRef(state.acknowledged.selection);
  state.completedRank = rankFromRef(state.acknowledged.completed);
  // An unterminated EOF receipt survives a tick that does not reread it; only a delivered trailing
  // record replaces it.
  state.eof = inherited && inherited.eof ? { ...inherited.eof } : null;
  // The receipt as it was at the START of this tick. A reopened append interval re-reads exactly
  // this range; the record is already delivered evidence, so it is not delivered twice.
  state.reopenedEof = inherited && inherited.eof ? { ...inherited.eof } : null;

  /*
   * -- source receipts (pre-read proof) -----------------------------------------------------------
   *
   * Both anchored windows end at the FIXED `baseEnd`, so the hash and the offset it covers advance
   * together or not at all: a window that grew with the file could never re-prove its own hash.
   *
   * A content-fenced archive derives both anchors from its content fence: the identity IS the content,
   * so no plaintext frame is decoded here -- which is what keeps a header-only tick from having to
   * admit the tail before it can validate the header.
   */
  const contentFenced = dev === 'content' && typeof ino === 'string';
  const contentAnchor = (which, end) => sha256Hex(`content:${ino}:${which}:${end}`);
  const proveAnchors = (end) => {
    const headLength = Math.min(HEAD_ANCHOR_BYTES, end);
    const edgeLength = Math.min(EDGE_ANCHOR_BYTES, end);
    if (contentFenced) return { ok: true, headAnchor: contentAnchor('head', end), edgeAnchor: contentAnchor('edge', end), edgeAt: end };
    const head = readProof(0, headLength);
    if (!head.ok) return { ok: false };
    const edge = readProof(end - edgeLength, end);
    if (!edge.ok) return { ok: false };
    return { ok: true, headAnchor: sha256Hex(head.buffer), edgeAnchor: sha256Hex(edge.buffer), edgeAt: end };
  };
  let anchors = proveAnchors(baseEnd);
  if (!anchors.ok) return fail('SCAN_READ_UNAVAILABLE', 'native transcript could not be read');
  if (inherited && (anchors.headAnchor !== inherited.source.headAnchor || anchors.edgeAnchor !== inherited.source.edgeAnchor)) {
    // The anchored windows no longer hash the same under the same dev/ino. That is a DIFFERENT source
    // behind the same fence, so the progress is reset -- a safe restart, never a permanent mismatch
    // loop, and never a mixed-source publication.
    resetReason = resetReason || 'anchor_changed';
    inherited = null;
  }
  if (resetReason) diagnostics.push({ source: 'native-scan', code: 'SCAN_RESET', message: `native scan progress reset (${resetReason})` });
  /*
   * A reset re-derives the geometry from the CURRENT source and DISCARDS every acknowledged
   * receipt of the old bytes -- refs, ranks, the EOF receipt and the lane cursors. Keeping them would
   * let a replaced file inherit (or be suppressed by) a cursor that described different bytes.
   */
  if (resetReason) {
    baseEnd = size;
    tailFloor = Math.max(0, baseEnd - ORIGINAL_TAIL_BYTES);
    truncated = baseEnd > ORIGINAL_TAIL_BYTES;
    state.baseEnd = baseEnd;
    state.tailFloor = tailFloor;
    state.truncated = truncated;
    state.dev = dev; state.ino = ino; state.size = size; state.mtimeMs = mtimeMs;
    state.acknowledged = emptyEvidence();
    state.selectionRank = null;
    state.completedRank = null;
    state.eof = null;
    // The anchor receipts must describe the NEW frontier: publishing the old baseEnd's anchors would
    // make the very next tick re-prove them against the new one and reset forever.
    anchors = proveAnchors(baseEnd);
    if (!anchors.ok) return fail('SCAN_READ_UNAVAILABLE', 'native transcript could not be read');
  }
  state.headAnchor = anchors.headAnchor;
  state.edgeAnchor = anchors.edgeAnchor;
  state.edgeAt = anchors.edgeAt;

  /*
   * An UNCHANGED source whose frame the fixed archive policy refused is not decoded again on every
   * ordinary probe. The refusal was already classified as terminal (workRemaining false) in the
   * checkpoint, so the same checkpoint is re-issued -- revision advanced, no reads, no decode -- until
   * the source identity or size actually changes.
   */
  if (inherited && inherited.coverage.blockedReason === 'archive_frame_refused'
      && inherited.coverage.workRemaining === false
      && size === inherited.source.size && mtimeMs === inherited.source.mtimeMs) {
    diagnostics.push({ source: 'native-scan', code: 'SCAN_FRAME_REFUSED', message: 'archive frame was already refused for this source identity' });
    const reissued = normalizeModelScanCheckpoint({ ...inherited, revision: state.nextRevision }, state.owner);
    return {
      observations: [], turnContext: null, checkpoint: reissued, inputRevision: requestRevision, sourceRevision: null,
      partial: true, coverage: reissued ? reissued.coverage : inherited.coverage, diagnostics,
      nativeSettingsAcknowledged: false, sawContext: false, bytesRead: 0,
    };
  }

  // -- Codex header ----------------------------------------------------------------------------
  const header = agentType === 'codex' ? resolveCodexHeader(state, inherited, size, read) : null;
  // A PRESENT foreign session_meta id, an unparseable header or a header READ FAILURE
  // is never acknowledged -- no checkpoint, no cursor, no native evidence. An absent/unrecognized id
  // stays permitted, exactly as it was.
  if (state.headerRejectedCode) return headerRefusal(state);

  // -- lanes ------------------------------------------------------------------------------------
  const history = inherited
    ? { ...inherited.history, terminals: inherited.history.terminals.map((t) => ({ ...t })) }
    : emptyLane(0, baseEnd);
  history.high = baseEnd;
  // For an untruncated file the eligible set starts at 0; for a truncated one jsonRows
  // discarded everything through the FIRST newline at/after tailFloor, and that deliberate exclusion is
  // NOT a gap. Both receipts are frozen after the initial probe -- later backfill and append ticks must
  // never move the boundary jsonRows drew.
  state.compatStart = inherited ? inherited.compatStart : (truncated ? null : 0);
  state.firstTailNewline = inherited ? inherited.firstTailNewline : null;
  history.low = inherited ? history.low : (truncated ? tailFloor : 0);
  let probing = false;
  if (truncated && state.compatStart === null) {
    const probe = probeCompatibilityStart(state, history, read);
    if (probe === 'blocked') return checkpointResult(state, { history, append: null, header }, inherited, 'blocked');
    probing = probe === 'undecided';
  }
  state.windowStart = state.compatStart === null ? baseEnd : state.compatStart;
  if (history.searchBefore > baseEnd) history.searchBefore = baseEnd;
  if (history.rightEnd > baseEnd) history.rightEnd = baseEnd;

  // -- append interval ---------------------------------------------------------------------------
  let append = null;
  /*
   * `done` means the interval's BYTES were fully covered -- it is not "this interval is
   * finished with". A budget-deferred JOIN keeps its already-covered interval (and its bounded markers)
   * alive across unchanged ticks, so a fresh ledger can settle or refuse the pair; the retry is bounded
   * because a repeat deferral is classified non-runnable below.
   */
  if (inherited && inherited.append && (!inherited.append.done || joinWorkPending(inherited))) {
    append = { ...inherited.append, terminals: inherited.append.terminals.map((t) => ({ ...t })) };
  } else if (size > baseEnd) {
    /*
     * Roll an append lane over: the next interval starts at the contiguous accepted endpoint, or reopens
     * an unterminated EOF record (valid OR invalid) from its own saved start so the appended bytes
     * complete THAT record instead of starting a second, noncontiguous one.
     *
     * The reopen applies to a COMPLETED append lane too -- the SECOND append is exactly the case
     * where the previously captured last record had no newline, and starting the next interval at
     * append.high would leave that record's own start behind and never reopen it.
     */
    /*
     * The new interval begins at the PRIOR CONTIGUOUS ACCEPTED ENDPOINT (bounded to this stage), never
     * at the original baseEnd. Reopening from baseEnd re-read and re-reduced every byte of every earlier
     * append interval on each probe; the only reason to start below the frontier is an unterminated EOF
     * receipt, whose record the appended bytes may complete.
     */
    const priorAppend = inherited && inherited.append ? inherited.append : null;
    /*
     * An append interval (or an EOF reopen) is created ONLY when the source GREW beyond the
     * contiguous endpoint already accepted. An unterminated EOF that is unchanged is WAITING FOR APPEND --
     * not runnable reread work -- so it produces no lane, no I/O and no repeated proof; only real new bytes
     * (or a qualified reset) reopen the saved EOF range.
     */
    const priorAccepted = inherited ? inherited.acceptedEnd : baseEnd;
    const priorFrontier = priorAppend
      ? Math.max(priorAppend.high, inherited.acceptedEnd)
      : (inherited ? inherited.acceptedEnd : baseEnd);
    const eofStart = inherited && inherited.eof && inherited.eof.start !== null ? inherited.eof.start : null;
    const grew = size > priorAccepted;
    const low = (grew && eofStart !== null && eofStart < priorFrontier) ? eofStart : Math.max(baseEnd, priorFrontier);
    if (grew && size > low) append = emptyLane(low, size);
  }
  /*
   * A RETIRED append interval's gap health is carried, not forgotten. The history lane's mask is the
   * sticky "this source contains an unparsed region" receipt, so merging the retired lane's reasons keeps
   * health truthful across rollover without re-reading a byte of the retired interval. (The retired
   * interval's SPAN is deliberately NOT widened into the history envelope: that envelope also fences
   * same-lane terminal pairing, and inflating it would silently refuse legitimate pairs.)
   */
  if (inherited && inherited.append && inherited.append.done && inherited.append.gapMask !== 0) {
    history.gapMask |= inherited.append.gapMask;
    if (!state.gapReason) {
      state.gapReason = (inherited.append.gapMask & GAP.RECORD_BOUND) ? 'record_bound_exceeded'
        : (inherited.append.gapMask & GAP.MALFORMED) ? 'malformed_record'
          : (inherited.append.gapMask & GAP.TERMINAL_OVERFLOW) ? 'terminal_marker_bound' : 'gap_in_suffix';
    }
  }
  state.append = append;
  state.inheritedForCoverage = inherited;

  // -- scan -------------------------------------------------------------------------------------
  const lanes = { history, append };
  /*
   * The OWED join runs BEFORE the unrelated scan loop. Making this attempt after backfill
   * meant the scan could spend the fresh ledger first, so a genuinely fit pair was misclassified as
   * impossible (and the "dedicated" claim was false: the call really sat below the loop). The carried
   * interval is already byte-covered, so this skips the append body and charges only the pair's own bounded
   * re-read, and a deferral HERE (with a fresh ledger) is what may persist the bound verdict.
   */
  /*
   * The compatibility window may ALREADY be established by the captured checkpoint -- history
   * evaluated its original suffix and stopped older backfill once the required facts were found, so
   * `history.done` is false while `history.searchBefore <= compatStart` is true. Deriving that fact from the
   * captured cursor BEFORE the dedicated join keeps the join's coverage guard honest; without it the early
   * call returned before any reread while `joinAttempted` still suppressed the late attempt forever.
   */
  if (!state.windowEvaluated && !history.pendingRecord && history.searchBefore <= state.windowStart) {
    state.windowEvaluated = true;
  }
  let joinAttempted = false;
  if (inherited && joinWorkPending(inherited)) {
    joinAttempted = true;
    joinAppendedCompletion(state, lanes, inherited, { dedicated: true });
  }
  let nextLane = inherited ? inherited.nextLane : 'history';
  const scanLimit = scanCeiling(ledger);
  const acknowledged = acknowledgedOf(inherited);
  for (let guard = 0; !probing && guard <= MAX_ITERATIONS; guard += 1) {
    if (state.iterations >= MAX_ITERATIONS || state.records >= MAX_PARSED_RECORDS) break;
    if (ledger.spent + 1 > scanLimit) break;
    if (!state.windowEvaluated && history.searchBefore <= state.windowStart) state.windowEvaluated = true;
    const windowDone = state.windowEvaluated || history.done;
    const appendDone = !lanes.append || lanes.append.done;
    if (windowDone && appendDone) {
      /*
       * Sufficiency may stop OLDER extension only AFTER the whole original eligible interval
       * AND the captured append interval have been evaluated. Stopping earlier would change the winner
       * the old tail read produced (out-of-order timestamps live inside that window) and would skip
       * append work.
       *
       * The gate below decides whether OLDER extension is OWED; it must never be mistaken for "the
       * cursor reached BOF". A lane whose lower TARGET is 0 is not a lane whose CURSOR has reached 0: in
       * the first case the scan still has the excluded leading interval to walk, and the step below is
       * where that walking happens. Setting the target and then continuing (rather than breaking) is what
       * makes evidence before the compatibility window reachable at all.
       */
      if (allRequiredFacetsProven(state, acknowledged, agentType)) break;
      if (history.low > 0) {
        // The lane stopped at the COMPATIBILITY floor, which is not BOF: jsonRows discarded everything
        // below it. Extend the lower target to 0 and let the step loop walk there.
        state.backfill = true;
        history.low = 0;
        history.done = false;
      } else if (history.done || (history.searchBefore <= history.low && !history.pendingRecord)) {
        // The lower target IS 0 and the cursor actually reached it: bounded absence, nothing left to read.
        break;
      }
    }
    const useAppend = nextLane === 'append' && !!lanes.append && !lanes.append.done;
    // The two lanes alternate in bounded slices so history backfill and a concurrent append share the
    // one ledger fairly. A file with no append interval keeps nextLane 'history'.
    nextLane = !lanes.append ? 'history' : useAppend ? 'history' : 'append';
    const lane = useAppend ? lanes.append : lanes.history;
    if (lane.done) continue;
    const outcome = stepLane(state, lane, useAppend ? 'append' : 'history');
    if (outcome === 'blocked') break;
  }
  state.nextLane = nextLane;

  /*
   * -- proof advancement over accepted clean intervals ---------------------------------------------
   *
   * The durable bridge proof is NOT a side effect of a completed pair. Every accepted CLEAN interval
   * extends the contiguous prefix, terminal or not: a pending context whose proof stopped before a clean
   * append interval could never join a completion appended after it (the broker's clean-page probe showed
   * acceptedEnd advancing 370 -> 443 -> 549 while the proof stayed at 370 and no completion was ever
   * observed). This runs BEFORE the join so the join's adjacency test sees the advanced proof.
   */
  advanceContextProof(state, lanes);

  // -- cross-lane completion join -----------------------------------------------------------
  // A terminal the append interval proves may complete a context the HISTORY interval acknowledged, but
  // only under an exact turn-key match and a contiguous, gap-free interval between them. When the owed
  // join already ran before the loop, this call is skipped: one attempt per call, never two.
  if (!joinAttempted) joinAppendedCompletion(state, lanes, inherited);

  // -- turn context (Codex only) -----------------------------------------------------------------
  if (run.wantTurnContext && agentType === 'codex') materializeTurnContext(state, inherited);

  return checkpointResult(state, { history, append, header }, inherited, null);
}

/*
 * `firstTailNewline` is the minimum delimiter inside the initial compatibility window,
 * found by a bounded FORWARD probe from tailFloor (64 KiB per read, two reads per tick). The probe
 * advances `history.low` while it is undecided, so an unusual file cannot make one tick reread the
 * same bytes forever. All probing is charged to the same ledger as the scan.
 */
function probeCompatibilityStart(state, history, read) {
  let cursor = history.low;
  // Bounded by the SAME per-tick ledger as the scan: the probe may spend the whole 2 MiB rather than a
  // fixed two blocks, which is what keeps a giant record crossing tailFloor from taking one tick per
  // 128 KiB of its own length. Whatever it does not finish stays a numeric cursor for the next tick.
  while (state.ledger.spent + 1 <= state.ledger.limit) {
    const end = Math.min(state.baseEnd, cursor + SEARCH_BLOCK_BYTES);
    if (end <= cursor) {
      // The whole compatibility window holds no delimiter: "or baseEnd if no newline".
      state.compatStart = state.baseEnd;
      state.firstTailNewline = null;
      history.low = state.baseEnd;
      history.searchBefore = state.baseEnd;
      history.rightEnd = state.baseEnd;
      return 'decided';
    }
    const block = read(cursor, end);
    if (!block.ok) return 'blocked';
    const index = block.buffer.indexOf(0x0a);
    if (index >= 0) {
      state.firstTailNewline = cursor + index;
      state.compatStart = cursor + index + 1;
      history.low = state.compatStart;
      history.searchBefore = state.baseEnd;
      history.rightEnd = state.baseEnd;
      return 'decided';
    }
    cursor = end;
  }
  history.low = cursor;
  history.searchBefore = cursor;
  history.rightEnd = cursor;
  return 'undecided';
}

/**
 * One bounded scan step in ONE lane. It locates the record immediately left of the lane's search
 * cursor, reads it whole (up to RECORD_CAP_BYTES) and reduces it. Returns 'progress', 'exhausted' or
 * 'blocked' -- 'blocked' saves the cursor and ends the tick rather than losing or replaying it.
 */
function stepLane(state, lane, laneName) {
  state.iterations += 1;
  /*
   * `lane.rightEnd` is the CURRENT record's exclusive right boundary and it is part of the
   * checkpoint. The delimiter search runs DOWN from it, so a search that stops at this tick's budget
   * boundary resumes at the right edge next tick instead of losing the record's suffix.
   */
  if (lane.pendingRecord) {
    // A bounded range that was already discovered is READ before any new delimiter work, so a
    // near-1 MiB record that did not fit last tick does not have to be re-found (and cannot be lost).
    // This branch runs BEFORE the delimiter floor can end the lane, so a pending record is always
    // consumed -- `done` is only ever set once the record has actually been delivered.
    const pendingStart = lane.pendingRecord.start;
    const pendingEnd = lane.pendingRecord.end;
    const pending = state.read(pendingStart, pendingEnd);
    if (!pending.ok) return 'blocked';
    lane.pendingRecord = null;
    lane.searchBefore = pendingStart;
    lane.rightEnd = pendingStart;
    deliver(state, lane, pendingStart, pendingEnd, pending.buffer, laneName);
    return lane.searchBefore <= lane.low ? (lane.done = true, 'exhausted') : 'progress';
  }
  // `recordEnd` is the CURRENT record's exclusive right edge; `searchBefore` is the delimiter-search
  // cursor inside it. Keeping them separate is what makes an interrupted search resumable.
  const recordEnd = lane.rightEnd;
  let searchBefore = lane.searchBefore;
  let start = null;
  let atFloor = false;
  while (searchBefore > lane.low) {
    // The CURRENT block is kept locally, so the ~650 records it usually holds cost one
    // read rather than one read each. The cache is per-tick only -- it is never part of the checkpoint.
    let block = state.blockCache;
    if (!block || block.lane !== laneName || block.start >= searchBefore || block.end < searchBefore) {
      const blockEnd = searchBefore;
      const blockStart = Math.max(lane.low, blockEnd - SEARCH_BLOCK_BYTES);
      const readResult = state.read(blockStart, blockEnd);
      if (!readResult.ok) { lane.searchBefore = searchBefore; lane.rightEnd = Math.max(searchBefore, lane.rightEnd); return 'blocked'; }
      block = { lane: laneName, start: blockStart, end: blockEnd, buffer: readResult.buffer };
      state.blockCache = block;
    }
    const newline = block.buffer.lastIndexOf(0x0a, searchBefore - block.start - 1);
    if (newline >= 0) {
      const absolute = block.start + newline;
      start = absolute + 1;
      searchBefore = absolute;
      break;
    }
    searchBefore = block.start;
    state.blockCache = null;
  }
  if (start === null) { start = lane.low; searchBefore = lane.low; atFloor = true; }
  lane.searchBefore = searchBefore;
  // Both cursors land on the delimiter that terminates the record just located, which is exactly the
  // right edge of the NEXT one -- so an interrupted search resumes at the right edge, not inside it.
  lane.rightEnd = searchBefore;
  const reachedFloor = atFloor;
  if (atFloor) {
    lane.searchBefore = lane.low;
    lane.rightEnd = lane.low;
    state.reachedBof = lane.low === 0 || state.reachedBof;
  }
  if (recordEnd <= start) {
    state.records += 1;
    if (reachedFloor) lane.done = true;
    return reachedFloor ? 'exhausted' : 'progress';
  }
  const length = recordEnd - start;
  if (length > RECORD_CAP_BYTES) {
    // A giant record is a bounded gap with an explicit record_bound reason. Nothing is
    // buffered, no pendingRecord is invented, and the numeric cursor alone carries the progress.
    state.records += 1;
    markGap(lane, GAP.RECORD_BOUND, start, recordEnd);
    state.gapReason = state.gapReason || 'record_bound_exceeded';
    lane.searchBefore = start;
    lane.rightEnd = start;
    if (reachedFloor) lane.done = true;
    return reachedFloor ? 'exhausted' : 'progress';
  }
  // The record almost always lies inside the block the delimiter search just kept, so slicing it out
  // of that block is the normal path and a fresh bounded read is the fallback (the floor record, or a
  // block the walk already discarded). Either way the bytes are charged exactly once per read.
  const cached = state.blockCache;
  let recordBuffer = null;
  if (cached && cached.lane === laneName && cached.start <= start && recordEnd <= cached.end) {
    recordBuffer = cached.buffer.subarray(start - cached.start, recordEnd - cached.start);
  } else {
    const record = state.read(start, recordEnd);
    if (!record.ok) {
      // The range is DISCOVERED, so it is recorded as a bounded pending range and read directly
      // next tick. No delimiter work is repeated, and a near-1 MiB record cannot be starved out by the
      // header/probe/search costs that were already paid this tick.
      lane.searchBefore = start;
      lane.rightEnd = start;
      lane.pendingRecord = { start, end: recordEnd };
      return 'blocked';
    }
    recordBuffer = record.buffer;
  }
  deliver(state, lane, start, recordEnd, recordBuffer, laneName);
  // `done` is set AFTER the record was delivered, never before -- so the floor case cannot leave
  // an undelivered pendingRecord behind a lane the outer loop treats as exhausted.
  if (reachedFloor) lane.done = true;
  return reachedFloor ? 'exhausted' : 'progress';
}

function markGap(lane, reason, low, high) {
  // A bounded conservative envelope: a record we could not read might have held any facet, so the
  // facet bits are conservative, and gapLow/gapHigh are the envelope rather than a list.
  lane.gapMask |= reason | GAP.SELECTION | GAP.COMPLETED | GAP.CONTEXT;
  if (lane.gapLow === null || low < lane.gapLow) lane.gapLow = low;
  if (lane.gapHigh === null || high > lane.gapHigh) lane.gapHigh = high;
}

function deliver(state, lane, start, end, buffer, laneName) {
  state.records += 1;
  const endOfLane = end === lane.high;
  /*
   * A newline-only append REOPENS the record the previous tick already delivered as
   * its EOF receipt (the append interval starts at eof.start by design). That record is byte-identical
   * and its evidence is already acknowledged, so it is not delivered a second time -- the append
   * terminated it, it did not create a new event. A body extension changes the range and is delivered.
   */
  const priorEof = state.reopenedEof;
  if (laneName === 'append' && priorEof && priorEof.start === start && priorEof.end === end) return;
  // A ref whose recorded range is REOPENED is cleared before the record is reduced again, so a
  // stale receipt cannot outlive the evidence it described. The durable fact it once proved is the
  // runtime's business, not this checkpoint's.
  invalidateRefsAt(state, start, end);
  /*
   * Decode a COMPLETE candidate range with FATAL UTF-8. Buffer#toString would replace
   * an invalid sequence with U+FFFD and could turn malformed bytes into a DIFFERENT, syntactically valid
   * model or turn id -- evidence invented out of corruption. Invalid bytes are never evidence: a
   * newline-closed record becomes a gap, and the trailing region stays an unproven EOF that an append
   * may complete.
   */
  const decoded = decodeStrictUtf8(buffer);
  if (!decoded.ok) {
    if (endOfLane) state.eof = { start, end, valid: false };
    markGap(lane, GAP.MALFORMED, start, end);
    state.gapReason = state.gapReason || 'malformed_record';
    return;
  }
  const text = decoded.text;
  if (text.trim() === '') { if (endOfLane) state.eof = null; return; }
  let record = null;
  if (text[0] === '{') {
    try { const parsed = JSON.parse(text); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) record = parsed; }
    catch { record = null; }
  }
  if (record === null) {
    // Malformed data never invents model evidence. A malformed newline-CLOSED record is a gap, not a
    // pending EOF; only the trailing region of the lane is a reopenable EOF candidate.
    markGap(lane, GAP.MALFORMED, start, end);
    state.gapReason = state.gapReason || 'malformed_record';
    if (endOfLane) state.eof = { start, end, valid: false };
    return;
  }
  // A complete bounded JSON object at EOF is acceptable WITHOUT a final newline, and
  // its start offset is retained so an append can reopen exactly that record.
  if (endOfLane) state.eof = { start, end, valid: true };
  reduceRecord(state, lane, record, start, end);
}

/*
 * ONE authoritative acknowledged state, and invalidation by OVERLAP.
 *
 * An earlier revision compared a ref's range for exact equality against a field `rankFromRef` never
 * returned, so invalidation never fired at all -- and it could not have fired for the case that matters
 * most: an unterminated EOF record that GREW. The reopened range now overlaps every receipt that
 * described the old bytes, so those receipts (and the ranks derived from them) are dropped together.
 * The next tick re-derives them from the bytes actually present, or reports honest partial coverage.
 */
function rangesOverlap(a, b) { return a.start < b.end && b.start < a.end; }

function invalidateRefsAt(state, start, end) {
  const reopened = { start, end };
  const hit = (ref) => !!ref && ref.end > ref.start && rangesOverlap(ref, reopened);
  if (hit(state.acknowledged.selection)) {
    state.acknowledged.selection = null;
    state.selection = null;
    state.selectionRank = null;
  }
  if (hit(state.acknowledged.completed)) {
    state.acknowledged.completed = null;
    state.completed = null;
    state.completedRank = null;
  }
  if (hit(state.acknowledged.latestContext)) {
    state.acknowledged.latestContext = null;
    state.latestContext = null;
    state.latestContextPayload = null;
    state.turnContext = null;
  }
}

/*
 * Reduce ONE sanitized record through the shared adapters. Reduction is incremental and
 * backward, which is what makes the Codex terminal pairing correct: markers seen BEFORE a turn context
 * are the records to its RIGHT, and every context boundary empties them.
 */
function reduceRecord(state, lane, record, start, end) {
  const { owner, agentType, resumeId } = state;
  if (agentType === 'claude') {
    const identity = claudeIdentityCandidate(owner, record, start);
    if (identity) {
      const candidate = { ...identity, start, end };
      if (laterRank(state.selectionRank, candidate)) { state.selection = candidate; state.selectionRank = candidate; }
    }
    const turn = claudeTurnCandidate(owner, record, start);
    if (turn) {
      // The winner is chosen over EVERY bounded assistant model and only then emitted if concrete, so a
      // newer lateral alias suppresses an older concrete turn instead of falling back to it.
      const candidate = { ...turn, start, end };
      if (laterRank(state.completedRank, candidate)) { state.completed = candidate; state.completedRank = candidate; }
    }
    /*
     * A REFUSED turn (assistant row with `isApiErrorMessage`, whose `<synthetic>` model
     * `claudeTurnCandidate` can never name) keeps its OWN newest-wins slot, ranked by the SAME
     * (timestamp, offset) order. It is emitted only while it is NEWER than `state.completedRank` -- see
     * the emitter -- so a good turn after it wins and an acknowledged good turn still suppresses it.
     */
    const failure = claudeTurnFailureCandidate(owner, record, start);
    if (failure) {
      const candidate = { ...failure, start, end };
      if (laterRank(state.failureRank, candidate)) { state.failure = candidate; state.failureRank = candidate; }
    }
    return;
  }
  const terminal = codexTerminalCandidate(record);
  if (terminal && terminal.turnId) {
    if (lane.terminalOverflow) return;
    const turnKey = turnKeyOf(terminal.turnId);
    const existing = lane.terminals.findIndex((entry) => entry.turnKey === turnKey);
    if (existing >= 0) {
      // Reverse scan: the LAST write for a turn key is the FIRST chronological terminal for it.
      lane.terminals[existing] = { turnKey, start, end, outcome: terminal.outcome };
    } else if (lane.terminals.length < MAX_PENDING_TERMINALS) {
      lane.terminals.push({ turnKey, start, end, outcome: terminal.outcome });
    } else {
      // The fifth distinct id overflows. Nothing is retained until the next relevant
      // context boundary, and this interval can never emit a successful pair.
      lane.terminalOverflow = true;
      lane.terminals = [];
      markGap(lane, GAP.TERMINAL_OVERFLOW, start, end);
      state.gapReason = state.gapReason || 'terminal_marker_bound';
    }
    return;
  }
  const context = codexTurnContextCandidate(owner, record, start, resumeId);
  if (context) {
    const wasOverflowing = lane.terminalOverflow;
    lane.sawContext = true;
    state.sawContext = true;
    const turnKey = context.turnId ? turnKeyOf(context.turnId) : null;
    /*
     * Pairing is fenced by UNPARSED BYTES over the WHOLE
     * context -> terminal span, not just the context record. The candidate marker is chosen FIRST, and
     * then the lane's gap envelope is tested against [context.start, terminal.end): an unread record
     * anywhere in that interval could have been an intervening context, which would have cleared this
     * marker. A gap BELOW the context belongs to the older interval, so it leaves this pair usable.
     */
    const matchingTerminal = turnKey !== null
      ? lane.terminals.find((entry) => entry.turnKey === turnKey) || null : null;
    const gapFenced = !!matchingTerminal && lane.gapLow !== null && lane.gapHigh !== null
      && lane.gapLow < matchingTerminal.end && start < lane.gapHigh;
    const paired = !wasOverflowing && !gapFenced ? matchingTerminal : null;
    // Latest context and last successful turn are DISTINCT. The latest context is chosen by SOURCE
    // POSITION (the greatest offset, i.e. the newest record in the file), never by timestamp and never
    // by which lane happened to be scanned first -- an out-of-order timestamp must not steal it. The
    // acknowledged ref competes too, so an older backfill context read this tick cannot replace a
    // newer context a previous tick already acknowledged.
    const reference = state.latestContext || state.acknowledged.latestContext || null;
    if (reference === null || start > reference.start) {
      state.latestContext = { start, end, at: context.at, turnKey, terminal: paired ? { ...paired } : null,
        outcome: paired ? paired.outcome : context.model ? 'pending' : 'unknown', presentationEligible: !!context.model,
        /*
         * `clearThrough` is the EXCLUSIVE end of the contiguous prefix this lane has actually
         * evaluated. For a newline-terminated record the delimiter byte itself was read, so the covered
         * prefix reaches `end + 1`; for the lane's trailing (unterminated) record it reaches `end`. It is
         * never allowed past the ceiling the previous tick acknowledged, and a context discovered above
         * that ceiling keeps NULL until its interval is accepted.
         */
        clearThrough: contextProofAtDelivery(state, lane, start, end) };
      state.latestContextPayload = context.payload;
    }
    if (context.model && turnKey !== null && paired && paired.outcome === 'completed') {
      const candidate = { ...context, start, end, turnKey, source: 'codex:turn-context' };
      // The completed-turn winner keeps its own timestamp/index semantics.
      if (laterRank(state.completedRank, candidate)) { state.completed = candidate; state.completedRank = candidate; }
    }
    // Every context boundary clears the interval markers -- an invalid-model context is one too.
    lane.terminals = [];
    lane.terminalOverflow = false;
    return;
  }
  const settings = codexSettingsCandidate(owner, record, start, resumeId);
  if (settings) {
    const candidate = { ...settings, start, end };
    if (laterRank(state.selectionRank, candidate)) { state.selection = candidate; state.selectionRank = candidate; }
  }
}

/*
 * The Codex rollout header. Absent or unrecognized ids are permitted exactly as before;
 * a PRESENT foreign session_meta id is rejected. The header is read locally inside the 2 MiB tick and
 * only an identity RECEIPT (binding + end offset) is retained -- never the line itself.
 */
function resolveCodexHeader(state, inherited, size, read) {
  const HEADER_MAX = 1024 * 1024;
  const CHUNK = 8 * 1024;
  /*
   * A header receipt that was already validated may be REUSED without rereading the line, provided
   * the source fence (path/root/dev/ino) is unchanged and the append-only anchor assumption holds
   * (see MODEL_SCAN_LIMITS.appendOnlyAnchorAssumption). An immutable content fence proves it outright.
   *
   * The append-only assumption is exactly that: APPEND ONLY. It does not prove the prefix was never
   * rewritten in place -- an in-place rewrite that preserved dev/ino, size and both anchors would go
   * unnoticed, and is deliberately out of scope for a bounded scanner. Without the reuse, a near-1 MiB
   * header plus a near-1 MiB body could never be scanned at all under the 2 MiB tick.
   */
  if (inherited && inherited.source.header && inherited.source.header.checked === true) {
    return { ...inherited.source.header };
  }
  const parts = [];
  let offset = 0;
  let headerLine = null;
  let end = 0;
  while (offset < size && offset < HEADER_MAX) {
    const chunkEnd = Math.min(size, HEADER_MAX, offset + CHUNK);
    const chunk = read(offset, chunkEnd);
    if (!chunk.ok) {
      // A header READ FAILURE is not header ABSENCE. Nothing downstream may treat this rollout as
      // having no header, so it refuses with its own reason rather than falling through.
      state.diagnostics.push({ source: 'native-scan', code: 'SCAN_HEADER_UNREADABLE', message: 'Codex rollout header could not be read' });
      state.headerRejectedCode = 'rollout_read_error';
      return null;
    }
    const newline = chunk.buffer.indexOf(0x0a);
    if (newline >= 0) {
      parts.push(chunk.buffer.subarray(0, newline));
      end = offset + newline;
      // The header is a COMPLETE line, so it is decoded strictly -- an invalid sequence must not
      // become U+FFFD and then parse as a different session id.
      const decodedHeader = decodeStrictUtf8(Buffer.concat(parts));
      if (!decodedHeader.ok) {
        state.diagnostics.push({ source: 'native-scan', code: 'SCAN_HEADER_INVALID', message: 'Codex rollout header is not valid UTF-8' });
        state.headerRejectedCode = 'rollout_header_invalid';
        return null;
      }
      headerLine = decodedHeader.text.replace(/^\uFEFF/, '');
      break;
    }
    parts.push(chunk.buffer);
    offset = chunkEnd;
    end = chunkEnd;
  }
  if (headerLine === null) {
    if (size > HEADER_MAX) {
      state.diagnostics.push({ source: 'native-scan', code: 'SCAN_HEADER_BOUND', message: 'Codex rollout header exceeded the 1 MiB read limit' });
      state.headerRejectedCode = 'rollout_header_bound_exceeded';
      return null;
    }
    const decodedTail = decodeStrictUtf8(Buffer.concat(parts));
    if (!decodedTail.ok) {
      state.diagnostics.push({ source: 'native-scan', code: 'SCAN_HEADER_INVALID', message: 'Codex rollout header is not valid UTF-8' });
      state.headerRejectedCode = 'rollout_header_invalid';
      return null;
    }
    headerLine = decodedTail.text.replace(/^\uFEFF/, '');
    end = offset;
  }
  if (headerLine.trim()) {
    try {
      const header = JSON.parse(headerLine);
      if (header && header.type === 'session_meta' && header.payload && header.payload.id != null) {
        const id = String(header.payload.id);
        if (id !== state.owner.providerSessionId && id !== state.resumeId) {
          state.diagnostics.push({ source: 'native-scan', code: 'SCAN_HEADER_FOREIGN', message: 'Codex rollout header does not match the requested thread' });
          state.headerRejectedCode = 'rollout_session_mismatch';
        }
      }
    } catch {
      state.diagnostics.push({ source: 'native-scan', code: 'SCAN_HEADER_INVALID', message: 'Codex rollout header could not be parsed' });
      state.headerRejectedCode = 'rollout_header_invalid';
      return null;
    }
  }
  return { checked: true, binding: sha256Hex(headerLine), end };
}

/*
 * Coverage is derived from BOTH lanes and from what was actually proven. A facet is `found` only
 * when a ref proves it -- and, in the completed slot, only when that ref is emittable. Gaps, an unread
 * append interval and an unfinished original window are carried in `partial`/`blockedReason` and keep
 * `workRemaining` honest; they are never allowed to read as exhaustive coverage.
 */
/*
 * The highest contiguous endpoint this tick can claim. When an eligible OLD join is retained,
 * the captured source may already be larger than it -- those new bytes are UNSCANNED, so coverage must keep
 * reporting runnable/partial work instead of declaring the source complete.
 */
function acceptedEndpointOf(state, lanes, inherited) {
  const append = lanes.append;
  if (append) return append.done ? append.high : (inherited ? inherited.acceptedEnd : state.baseEnd);
  return Math.max(lanes.history.high, inherited ? inherited.acceptedEnd : 0);
}

function deriveCoverage(state, lanes, agentType) {
  const history = lanes.history;
  const append = lanes.append;
  const acknowledged = state.acknowledged;
  const gapMask = history.gapMask | (append ? append.gapMask : 0);
  const windowDone = state.windowEvaluated || history.done;
  const appendDone = !append || append.done;
  const bofAbsence = history.done && history.low === 0 && windowDone;
  const selection = selectionRefOf(state, acknowledged) ? 'found' : bofAbsence ? 'absent' : 'pending';
  const completedRef = completedRefOf(state, acknowledged);
  const contextRef = state.latestContext || acknowledged.latestContext;
  /*
   * A context with no terminal is NOT a proved absence. Reaching BOF proves the FILE holds no
   * completed turn only while nothing is still unresolved; a pending/unknown latest context means the
   * turn may still complete, which is exactly the state the cross-lane join resumes from.
   */
  const contextUnresolved = !!contextRef && (contextRef.outcome === 'pending' || contextRef.outcome === 'unknown');
  const completed = completedRef
    ? (refYieldsObservation(completedRef) ? 'found' : 'pending')
    : (bofAbsence && !contextUnresolved) ? 'absent' : 'pending';
  const latestContext = agentType === 'claude' ? 'not_applicable' : contextRef ? 'found' : bofAbsence ? 'absent' : 'pending';
  const facetsProven = allRequiredFacetsProven(state, acknowledged, agentType);
  /*
   * RUNNABLE bounded work is distinguished from terminal unavailability by HOW the read failed.
   * An individually inadmissible archive frame (or a header that could not be read) is terminal: the
   * next tick would decode the same unchanged bytes and be refused again. A per-REQUEST union budget that
   * ran out after safe progress, or a transient source error, is legitimately runnable -- a fresh
   * per-request ledger and the preserved cursor are exactly how it resumes.
   */
  const terminalRefusal = state.archiveRefused || state.ledger.refusalTerminal;
  /*
   * Pending join work is runnable work (a fresh ledger may settle it), while a pair that
   * could not fit a fresh tick is an explicit bounded NON-RUNNABLE verdict -- never an endless retry and
   * never a budget increase.
   */
  const joinUnavailable = state.joinUnavailable === true || boundRetained(state);
  // New bytes beyond the contiguous endpoint are UNSCANNED work, even when an old pair just settled.
  const newBytesOwed = state.size > acceptedEndpointOf(state, lanes, state.inheritedForCoverage);
  const workRemaining = !terminalRefusal && !joinUnavailable
    && (newBytesOwed || state.joinPending === true || !windowDone || !appendDone || (!facetsProven && !bofAbsence));
  const waitingForAppend = appendDone && !!state.eof && state.eof.valid === false;
  let blockedReason = null;
  if (terminalRefusal) blockedReason = 'archive_frame_refused';
  else if (joinUnavailable) blockedReason = 'pair_read_bound';
  else if (state.ledger.refusalCode !== null) blockedReason = 'read_unavailable';
  else if (state.gapReason) blockedReason = state.gapReason;
  else if ((gapMask & (GAP.MALFORMED | GAP.RECORD_BOUND | GAP.TERMINAL_OVERFLOW | GAP.READ_BLOCKED)) !== 0) blockedReason = 'gap_in_suffix';
  else if (waitingForAppend) blockedReason = 'eof_incomplete';
  return { selection, completed, latestContext, workRemaining, waitingForAppend, blockedReason };
}

function checkpointResult(state, lanes, inherited, blocked) {
  const { history, append, header } = lanes;
  const selection = selectionRefOf(state, state.acknowledged);
  const completed = completedRefOf(state, state.acknowledged);
  const latestContext = state.latestContext || state.acknowledged.latestContext || null;
  const coverage = blocked === 'blocked'
    /*
     * A blocked tick is runnable ONLY while the refusal is resumable. An individually inadmissible
     * archive frame stays terminal here too -- forcing workRemaining=true would turn a refusal the policy
     * will repeat into a permanent retry loop.
     */
    ? { ...deriveCoverage(state, lanes, state.agentType),
      workRemaining: !(state.archiveRefused || state.ledger.refusalTerminal),
      blockedReason: (state.archiveRefused || state.ledger.refusalTerminal) ? 'archive_frame_refused' : 'read_unavailable' }
    : deriveCoverage(state, lanes, state.agentType);
  /*
   * Observations come from CANDIDATES FOUND THIS TICK. An acknowledged ref is a rank receipt
   * with no value in it, so re-emitting from one would mean synthesizing a model value from an offset --
   * forbidden. A later tick that re-proves the same bytes therefore reports coverage without repeating
   * the fact, and a ref-derived rank never becomes an emitted model.
   */
  const observations = [];
  if (state.agentType === 'claude') {
    observations.push(...claudeIdentityObservations(state.owner, state.selection),
      ...claudeTurnObservations(state.owner, state.completed));
    /*
     * The refused-turn fact, under the rule the comment above states: `state.failure`
     * is a CANDIDATE FOUND THIS TICK, so a tick that read no new bytes emits nothing and no observation is
     * ever synthesized from a checkpoint ref (`state.failure` is deliberately not persisted). It is open
     * only while it ranks LATER than `state.completedRank`, which is the newest completed turn of THIS tick
     * or the one the checkpoint ACKNOWLEDGED (seeded at runScan from `state.acknowledged.completed`, see
     * `state.completedRank = rankFromRef(state.acknowledged.completed)`) -- the same (timestamp, offset)
     * order the whole-tail decoder `claudeModelObservations` applies to (timestamp, index).
     */
    if (laterRank(state.completedRank, state.failure)) {
      observations.push(...claudeTurnFailureObservations(state.owner, state.failure));
    }
  } else {
    observations.push(...codexSettingsObservations(state.owner, state.selection),
      ...codexTurnObservations(state.owner, state.completed));
  }
  const gapMask = history.gapMask | (append ? append.gapMask : 0);
  // Only an INDIVIDUALLY inadmissible frame is terminal unavailability (the retry would decode
  // the same unchanged frame again); a union-budget exhaustion or a transient error stays runnable.
  state.archiveRefused = state.archiveRefused || state.ledger.refusalTerminal;
  const partial = !allRequiredFacetsProven(state, state.acknowledged, state.agentType) || gapMask !== 0
    || !(state.windowEvaluated || history.done) || (!!append && !append.done) || state.archiveRefused
    || state.size > acceptedEndpointOf(state, lanes, inherited);
  // Publication requires the pinned descriptor AND the current logical source to still be the
  // source that was read. A replacement landing mid-read produces NO checkpoint at all -- never a
  // mixed-source cursor.
  const sourceStable = proveSourceUnchanged(state);
  /*
   * A FAILED source proof is a publication fence, not a diagnostic. The observer and the runtime
   * consume this result BEFORE anything is persisted, so returning the observations of a scan whose
   * source could not be re-proved would leak evidence for a file that is no longer the one read --
   * nulling only the checkpoint leaves the facts behind. Every native observation, the turn context, the
   * checkpoint and any healthy/current coverage claim are withdrawn together.
   */
  if (!sourceStable) {
    state.diagnostics.push({ source: 'native-scan', code: 'SCAN_SOURCE_CHANGED', message: 'native transcript changed during the scan' });
    return {
      observations: [], turnContext: null, checkpoint: null, inputRevision: state.requestRevision,
      sourceRevision: null, partial: true,
      coverage: { selection: 'gap', completed: 'gap', latestContext: 'gap', workRemaining: false,
        waitingForAppend: false, blockedReason: 'read_unavailable' },
      nativeSettingsAcknowledged: false, sawContext: false, bytesRead: state.ledger.spent,
      diagnostics: state.diagnostics,
    };
  }
  const candidate = {
    schemaVersion: SCHEMA_VERSION, owner: { ctmSessionId: state.owner.ctmSessionId, agentType: state.owner.agentType,
      providerSessionId: state.owner.providerSessionId, processGeneration: state.owner.processGeneration },
    routeBinding: routeBindingOf(state.owner), revision: state.nextRevision,
    source: { pathKey: pathDigest(state.fileKey || ''), rootKey: rootDigest(state.rootKeyValue || ''),
      dev: state.dev, ino: state.ino, size: state.size, mtimeMs: state.mtimeMs,
      headAnchor: state.headAnchor, edgeAt: state.edgeAt || 0, edgeAnchor: state.edgeAnchor || sha256Hex(''), header },
    baseEnd: state.baseEnd, tailFloor: state.tailFloor, compatStart: state.compatStart === undefined ? null : state.compatStart,
    firstTailNewline: state.firstTailNewline === undefined ? null : state.firstTailNewline,
    /*
     * The highest CONTIGUOUS processed append endpoint. The append lane scans BACKWARD, so its
     * search cursor proves [cursor, high) -- reporting the cursor as "accepted" would claim the UNREAD
     * [low, cursor) gap as covered, and would move backwards on later ticks. While the interval is
     * unfinished the previous contiguous endpoint stands; only a completed interval advances to its own
     * high endpoint.
     */
    acceptedEnd: append
      ? (append.done ? append.high : Math.max(inherited ? inherited.acceptedEnd : state.baseEnd, append.low))
      // With no live append interval the endpoint is still MONOTONE: a completed interval accepted last
      // tick keeps its high endpoint even though no lane carries it any more.
      : Math.max(history.high, inherited ? inherited.acceptedEnd : 0),
    history, append, nextLane: state.nextLane || (inherited ? inherited.nextLane : 'history'),
    eof: state.eof ? { ...state.eof } : null,
    evidence: { selection, completed, latestContext }, coverage,
  };
  const checkpoint = normalizeModelScanCheckpoint(candidate, state.owner);
  if (!checkpoint) state.diagnostics.push({ source: 'native-scan', code: 'SCAN_CHECKPOINT_REJECTED', message: 'native scan checkpoint exceeded its bounds' });
  return {
    observations,
    turnContext: state.turnContext || null,
    checkpoint,
    // The ORIGINAL request token, echoed unchanged -- including on a reset, so main can acknowledge a
    // rotation against the revision it issued rather than against "1" or null.
    inputRevision: state.requestRevision,
    /*
     * The source identity is the file plus the FACTS' own event identity -- the acknowledged
     * refs' (source, offsets, timestamp, rank) and the context's turn key/outcome. The checkpoint's
     * cursor revision is deliberately NOT part of it (an unchanged source must not look different every
     * tick), and neither is the adapter's per-observation `sourceRevision`: a fact re-read from an
     * acknowledged ref has no uuid to repeat, so hashing observations would change purely because the
     * same source was read through a different path.
     */
    sourceRevision: sha256Hex(JSON.stringify([state.fileKey, state.dev, state.ino, state.size,
      refIdentity(selection), refIdentity(completed), contextIdentity(latestContext)])),
    partial,
    diagnostics: state.diagnostics,
    coverage,
    nativeSettingsAcknowledged: state.agentType === 'codex'
      && (!!selectionRefOf(state, state.acknowledged)),
    sawContext: !!state.sawContext,
    bytesRead: state.ledger.spent,
  };
}

function refIdentity(ref) {
  return ref ? [ref.source, ref.start, ref.end, ref.at, ref.selectionKind] : null;
}

function contextIdentity(ref) {
  return ref ? [ref.start, ref.end, ref.at, ref.turnKey, ref.outcome] : null;
}

/*
 * The post-read proof. The pinned descriptor must still describe the bytes that were read, and
 * the logical path must still resolve to the SAME source -- identity included, not just size and mtime.
 * A same-size replacement that preserved mtime is a different inode (or, for an archive, a different
 * content hash), and it is exactly the case size+mtime comparison silently accepted. The logical lookup
 * runs under the same fixed archive policy as the scan, never under unconstrained caller options, so a
 * changed archive source cannot trigger a fresh decode outside the promised policy/union accounting.
 */
function proveSourceUnchanged(state) {
  let logicalFd = null;
  try {
    const after = state.ops.fstatSync(state.fd);
    if (after.size !== state.stat.size || after.mtimeMs !== state.stat.mtimeMs
        || after.dev !== state.stat.dev || after.ino !== state.stat.ino) return false;
    /*
     * The CURRENT logical path is resolved through the SAME owned ops instance -- one request
     * ledger, one archive policy -- instead of a separate statTranscriptSync call, which would build its
     * own private ledger and let a source replaced by an archive mid-scan spend decode budget outside this
     * item's union. The extra descriptor is closed here, in finally.
     */
    logicalFd = state.ops.openSync(state.fileKey);
    const logical = state.ops.fstatSync(logicalFd);
    return logical.size === state.stat.size && logical.mtimeMs === state.stat.mtimeMs
      && logical.dev === state.stat.dev && logical.ino === state.stat.ino;
  } catch { return false; } finally {
    if (logicalFd !== null) { try { state.ops.closeSync(logicalFd); } catch (error) { void error; } }
  }
}

module.exports = {
  scanNativeModelEvidence,
  normalizeModelScanCheckpoint,
  MODEL_SCAN_LIMITS: Object.freeze({
    SCHEMA_VERSION, TICK_BUDGET_BYTES, RECORD_CAP_BYTES, SEARCH_BLOCK_BYTES, MAX_PARSED_RECORDS, MAX_ITERATIONS,
    ORIGINAL_TAIL_BYTES, CHECKPOINT_MAX_BYTES, MAX_PENDING_TERMINALS, MAX_TERMINALS_TOTAL, ARCHIVE_LIMITS,
    POST_PROOF_RESERVE_BYTES, MAX_ID_BYTES,
    /*
     * Stated where a reader will find it: reusing a validated header receipt across ticks assumes the
     * source is APPEND-ONLY. Under the same path/root/dev/ino, with the same size-or-larger and both
     * boundary anchors re-proving, appended bytes cannot change a header already read. The assumption
     * does NOT prove arbitrary in-place PREFIX immutability: a rewrite that preserved dev/ino, size and
     * both anchors is not detected, and detecting it would require reading the prefix on every tick --
     * which is the unaffordable work this module exists to avoid. An immutable content fence (dev
     * 'content') proves the stronger property outright.
     */
    appendOnlyAnchorAssumption: true,
  }),
};
