'use strict';

/*
 * Contextual proof, re-read and join helpers, extracted VERBATIM from
 * lib/coding-session-model-scan.js (cohesive extraction; the scanner had passed its 1500-line cap).
 *
 * This module owns no I/O: it never opens, stats, decodes or reads a file itself. Every byte it inspects is
 * produced by the caller's injected `read(start, end)` callback, which is why the same code can be driven by
 * the bounded scanner ledger without granting this module any new authority. Constants come from the pure
 * checkpoint leaf; record decoding comes from the shared provider adapters -- one copy of each.
 */

const { RECORD_CAP_BYTES, turnKeyOf, isOffset } = require('./coding-session-model-scan-checkpoint');
const { laterRank, codexTurnContextCandidate, codexTerminalCandidate } = require('./coding-session-model-adapters');

const FATAL_UTF8 = new TextDecoder('utf-8', { fatal: true });


function decodeStrictUtf8(buffer) {
  try { return { ok: true, text: FATAL_UTF8.decode(buffer) }; } catch (error) { void error; return { ok: false, text: null }; }
}


/*
 * A DONE append interval whose bounded markers still hold an unresolved latest context's terminal
 * is carrying PENDING JOIN WORK. That is computed from the checkpoint alone (no new field, no queue): the
 * interval covered its bytes, the pair was never re-proved, and retiring the lane would silently drop the
 * completion it may still licence.
 */
function refKeyOf(ref) { return ref ? `${ref.start}:${ref.end}:${ref.turnKey}` : null; }

// Is a previously persisted pair-bound verdict still binding for the CURRENT ref?


function boundRetained(state) {
  if (!state.boundRefKey) return false;
  const ref = state.latestContext || (state.acknowledged && state.acknowledged.latestContext) || null;
  return ref !== null && refKeyOf(ref) === state.boundRefKey;
}


function joinWorkPending(prior) {
  const lane = prior && prior.append;
  const ref = prior && prior.evidence && prior.evidence.latestContext;
  /*
   * Pending join work is the SAME eligibility the join itself applies -- an EXACT
   * unresolved latest context, a RETAINED marker for that exact turn inside the interval, a bridge or local
   * proof that reaches the interval start, and no already-persisted impossible-pair verdict. A looser
   * ID-only test kept a REFUSED old append pending forever, so later context/completion bytes were never
   * scanned.
   */
  if (!lane || lane.done !== true || lane.gapMask !== 0 || !Array.isArray(lane.terminals) || lane.terminals.length === 0) return false;
  if (!ref || ref.turnKey === null) return false;
  if (ref.outcome !== 'pending' && ref.outcome !== 'unknown') return false;
  const terminal = lane.terminals.find((entry) => entry.turnKey === ref.turnKey);
  if (!terminal) return false;
  if (terminal.start < ref.end || terminal.end > lane.high || terminal.start < lane.low) return false;
  if (!(ref.start >= lane.low) && !(ref.clearThrough !== null && ref.clearThrough >= lane.low)) return false;
  // A PERSISTED impossible-pair verdict stays authoritative until the source/ref changes (which is what
  // produces a checkpoint without the reason), so the pair is not re-read or re-decoded on every probe.
  if (prior.coverage && prior.coverage.workRemaining === false && prior.coverage.blockedReason === 'pair_read_bound') return false;
  return true;
}


/*
 * The caller asked for the turn context. A context materialized THIS tick is emitted
 * directly. An ACKNOWLEDGED context from a previous tick is REREAD under the same byte budgets -- never
 * reconstructed from durable model state -- and an unreadable reread returns explicit partial coverage
 * with no fabricated posture.
 */
/*
 * A context is reread from its recorded ref and re-VALIDATED with the same provider decoder
 * before anything is published -- record type, exact thread, exact turn id, the ref's own range and its
 * recorded timestamp must all still agree. A ref that no longer decodes to the fact it claimed yields
 * NO context at all, rather than a posture assembled from a stored outcome.
 */
function rereadContext(state, ref, read) {
  const invalid = () => ({ ok: false, deferred: false, permanent: false, reason: 'invalid', payload: null, candidate: null });
  const range = readParsedRange(state, ref, read);
  /*
   * This wrapper MUST carry the typed failure through. Dropping `permanent`/`reason` made an
   * archive terminal refusal indistinguishable from a JSON/type mismatch, so an availability failure was
   * treated as if the acknowledged fact had changed. Only the 'invalid' reason (a real decode/type/thread/
   * turn/timestamp mismatch) may invalidate the receipt.
   */
  if (!range.ok) {
    return { ok: false, deferred: range.deferred === true, permanent: range.permanent === true,
      reason: range.reason || 'io', payload: null, candidate: null };
  }
  const parsed = range.record;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return invalid();
  const candidate = codexTurnContextCandidate(state.owner, parsed, ref.start, state.resumeId);
  if (!candidate) return invalid();
  if (candidate.at !== ref.at) return invalid();
  if (ref.turnKey !== null && (candidate.turnId === null || turnKeyOf(candidate.turnId) !== ref.turnKey)) return invalid();
  if (ref.turnKey === null && candidate.turnId !== null) return invalid();
  return { ok: true, deferred: false, permanent: false, reason: null, payload: candidate.payload, candidate };
}


/*
 * A bounded reread of an already-recorded range under the SAME ledger and the SAME strict
 * decoder as the scan. A range that does not fit this tick is reported as deferred (never as "the fact is
 * gone"), so the caller can retain its pending proof instead of discarding it.
 */
function readParsedRange(state, ref, read) {
  if (!ref || !Number.isSafeInteger(ref.start) || !Number.isSafeInteger(ref.end) || ref.end < ref.start) {
    // A malformed RANGE is a semantic invalidation, never an availability problem.
    return { ok: false, deferred: false, permanent: false, reason: 'invalid', record: null };
  }
  if (ref.end - ref.start > RECORD_CAP_BYTES) {
    return { ok: false, deferred: false, permanent: false, reason: 'invalid', record: null };
  }
  const cached = state.blockCache;
  let buffer = null;
  if (cached && cached.start <= ref.start && ref.end <= cached.end) {
    buffer = cached.buffer.subarray(ref.start - cached.start, ref.end - cached.start);
  } else {
    const record = read(ref.start, ref.end);
    /*
     * A failed REREAD is not a semantic invalidation. This scanner's own byte budget
     * is deferrable, and a TYPED archive union exhaustion that a fresh ledger would admit is temporary too --
     * the bounded receipt and its markers must survive it. `permanent` is true ONLY for a TYPED refusal
     * whose `retryableWithFreshLedger` is exactly false (reported as `archive_terminal`); an untyped or
     * otherwise unproven error is an availability failure reported as `io` with `permanent: false`, never as
     * a policy verdict. In every case the fact ref is not rewritten here: the pair is either left runnable or
     * declared bound instead.
     */
    if (!record.ok) {
      const typed = typeof record.error?.archiveBudgetKind === 'string';
      const provable = typed && record.error.retryableWithFreshLedger === true;
      const permanent = typed && record.error.retryableWithFreshLedger === false;
      /*
       * The CLOSED local reason set is budget | archive_union | archive_terminal | io |
       * invalid. Only the last one is a semantic invalidation of the fact ref; the others are availability
       * problems that must never be reported as "the fact changed".
       */
      const reason = record.reason === 'budget' ? 'budget' : provable ? 'archive_union' : permanent ? 'archive_terminal' : 'io';
      return { ok: false, deferred: reason === 'budget' || reason === 'archive_union', permanent, reason, record: null };
    }
    buffer = record.buffer;
  }
  const decoded = decodeStrictUtf8(buffer);
  if (!decoded.ok) {
    // A fatal UTF-8 failure inside a COMPLETE range is malformed content -- invalid, not io.
    return { ok: false, deferred: false, permanent: false, reason: 'invalid', record: null };
  }
  let parsed = null;
  try { parsed = JSON.parse(decoded.text); } catch { parsed = null; }
  return { ok: true, deferred: false, record: parsed };
}


/*
 * The append interval may COMPLETE a context the history interval acknowledged, but
 * only under an exact turn-key match and only when the interval between them is contiguous and gap-free.
 * Both refs are reread under the same budget: the context supplies the original turn metadata and the
 * terminal supplies the outcome.
 */
/*
 * The proof a freshly delivered context may carry, including the INITIAL CLEAN SUFFIX.
 *
 * The broker's probe showed the remaining hole: with a file of `context + clean agent_message`, the
 * context certified only its own delimiter (370) and never the clean bytes AFTER it, so the first append
 * interval (low = baseEnd = 443) was never ADJACENT and no later completion could ever be paired.
 *
 * The backward walk reads records to the RIGHT of the context BEFORE it reaches the context, so those
 * bytes really are evaluated. A context may therefore certify forward to the lane's high endpoint when,
 * and only when:
 *   - it is the NEWEST context by source position (`newestContext`): an older backfilled context must not
 *     inherit a prefix that belongs to a newer one;
 *   - the walked span between it and that endpoint contains NO unparsed record (no gap envelope overlap);
 *   - the endpoint is within the SOURCE CURSOR bound this tick may certify (`proofCeiling`).
 * Anything else keeps `clearThrough: null` -- a first-class state for a context discovered above the
 * accepted endpoint, whose LOCAL pair is still valid and whose proof is upgraded later.
 */
function contextProofAtDelivery(state, lane, start, end) {
  const cleanTo = Math.min(lane.high, state.proofCeiling);
  const reference = state.latestContext || state.acknowledged.latestContext || null;
  const newestContext = reference === null || start > reference.start;
  const gapOverlap = lane.gapLow !== null && lane.gapHigh !== null
    && lane.gapLow < lane.high && lane.gapHigh > start;
  if (newestContext && !gapOverlap && cleanTo >= end) return cleanTo;
  return end <= state.proofCeiling ? end : null;
}


/*
 * Extend the latest context's proof over an ACCEPTED CLEAN interval, with or without a terminal.
 *
 * Guards (unchanged in spirit): the interval must be COMPLETE and gap-free (a lane that saw an unparsed
 * record cannot certify anything), and the proof must be ADJACENT -- the certified prefix reaches the
 * interval's start exactly, so no byte between them is unproved. A context that itself lies inside the
 * interval (its proof still null, e.g. because it was discovered above the accepted endpoint) is upgraded
 * by the same rule, which is the "null partial upgrade" case. A NEWER context simply has its own prefix,
 * and the same adjacency rule then applies to it.
 */
function advanceContextProof(state, lanes) {
  if (state.agentType !== 'codex') return;
  const append = lanes.append;
  if (!append || append.done !== true || append.gapMask !== 0) return;
  const ref = state.latestContext || state.acknowledged.latestContext || null;
  if (!ref) return;
  const adjacent = ref.clearThrough === null ? ref.start >= append.low : ref.clearThrough >= append.low;
  if (!adjacent) return;
  // The interval was read contiguously through its high endpoint, so that is the new exclusive proof end.
  const next = Math.max(append.high, ref.clearThrough === null ? 0 : ref.clearThrough);
  if (next > append.high) return;
  const updated = { ...ref, clearThrough: next };
  if (state.latestContext === ref) state.latestContext = updated;
  if (state.acknowledged.latestContext === ref) state.acknowledged.latestContext = updated;
}


function joinAppendedCompletion(state, lanes, inherited, { dedicated = false } = {}) {
  if (state.agentType !== 'codex') return;
  // A retained bound verdict means the pair was already proved unreadable for THIS ref: no decode, no retry.
  if (boundRetained(state)) return;
  const append = lanes.append;
  if (!append || !append.done || append.gapMask !== 0) return;
  if (!(state.windowEvaluated || lanes.history.done)) return;
  const ref = state.latestContext || state.acknowledged.latestContext;
  if (!ref || ref.turnKey === null) return;
  // An already proved terminal is never replaced by a later duplicate completion. Only an
  // UNRESOLVED context may be joined, so pending -> abort stays aborted when a completion follows.
  if (ref.outcome !== 'pending' && ref.outcome !== 'unknown') return;
  const terminal = append.terminals.find((entry) => entry.turnKey === ref.turnKey);
  if (!terminal) return;
  /*
   * Contiguity is NOT "the append interval covers the context bytes". A normal context record ends
   * BEFORE its own newline, so append.low > ref.end is the ORDINARY case (the append interval starts at
   * the old frontier, ref.end is the newline that ended the context). What must be proven is that no
   * byte between the context and the terminal could have been an intervening context or an unread gap:
   *  - the terminal lies inside the captured append interval and to the RIGHT of the context;
   *  - the span [ref.end, append.low) is already covered by the history lane's own walk (its cursor
   *    passed below it) and carries no gap envelope overlapping the span.
   */
  if (terminal.start < ref.end || terminal.end > append.high || terminal.start < append.low) return;
  /*
   * A CROSS-INTERVAL bridge needs the durable proof to reach the captured interval -- an
   * unproven byte between the context's certified prefix and `append.low` is exactly what a retired
   * append interval's gap leaves behind, and a sticky health mask cannot see it. The certified prefix and
   * the captured interval must therefore be ADJACENT (the delimiter byte between them is not data).
   * A context that itself lies inside the captured interval is a LOCAL pair and needs no bridge.
   */
  const localPair = ref.start >= append.low;
  // No "+1" allowance. The certified prefix is an exclusive evaluated end, so the bridge is proved
  // exactly when it reaches the captured interval's start -- any byte between them is UNPROVED.
  const bridgeProved = ref.clearThrough !== null && ref.clearThrough >= append.low;
  if (!localPair && !bridgeProved) return;
  const joinLow = ref.end;
  if (append.low > joinLow) {
    const history = lanes.history;
    const walkedPast = history.done || history.searchBefore <= joinLow;
    if (!walkedPast) return;
    if (history.gapLow !== null && history.gapHigh !== null
        && history.gapLow < append.low && history.gapHigh > joinLow) return;
  }
  const reread = rereadContext(state, ref, state.read);
  if (!reread.ok) {
    state.diagnostics.push({ source: 'native-scan', code: 'SCAN_CONTEXT_UNPROVEN', message: 'acknowledged turn context could not be re-proven this tick' });
    if (reread.deferred) {
      /*
       * The pair did not fit THIS tick. The interval's bytes ARE covered, so `done` stays true
       * (flipping it would contradict the accepted endpoint and the proof it already carries). The work is
       * recorded as pending and carried by joinWorkPending(); ONLY a deferral inside the DEDICATED early
       * attempt (a fresh ledger doing nothing but this pair) persists the bounded impossible-pair verdict.
       */
      state.joinPending = true;
      if (dedicated) state.joinUnavailable = true;
    } else if (reread.reason === 'invalid') {
      /*
       * A real decode/type/thread/turn/timestamp mismatch: the receipt no longer describes the bytes, so it
       * is invalidated (this is the ONLY branch that may clear an acknowledged context).
       */
      state.acknowledged.latestContext = null;
      state.latestContext = null;
      state.latestContextPayload = null;
      state.diagnostics.push({ source: 'native-scan', code: 'SCAN_CONTEXT_REFUSED', message: 'acknowledged turn context no longer decodes to the recorded turn' });
    } else if (reread.permanent) {
      // A proved-permanent frame refusal: no budget will help, so the pair is BOUNDED rather than retried.
      // The fact ref itself is kept (durable facts survive), and no completion is invented.
      state.joinUnavailable = true;
      state.diagnostics.push({ source: 'native-scan', code: 'SCAN_PAIR_BOUND', message: 'the context/terminal pair cannot be read under the fixed archive policy' });
    } else {
      /*
       * An IO/unproven AVAILABILITY failure is not a semantic invalidation. The ref, its markers
       * and the runnable owed join are PRESERVED so a later healthy probe can settle the pair; only the
       * `invalid` branch above may clear an acknowledged context, and an I/O blip must never be persisted as
       * a pair bound either.
       */
      state.joinPending = true;
      state.diagnostics.push({ source: 'native-scan', code: 'SCAN_CONTEXT_UNAVAILABLE', message: 'acknowledged turn context was temporarily unreadable; the join stays owed' });
    }
    return;
  }
  // The terminal is reread through the same bounded primitive/decoder as the context -- a marker
  // carried in from a checkpoint is a receipt, not a decoding result.
  const terminalRecord = readParsedRange(state, terminal, state.read);
  if (!terminalRecord.ok) {
    state.diagnostics.push({ source: 'native-scan', code: 'SCAN_TERMINAL_UNPROVEN', message: 'appended terminal could not be re-proven this tick' });
    if (terminalRecord.deferred) {
      state.joinPending = true;
      if (dedicated) state.joinUnavailable = true;
    } else if (terminalRecord.permanent) {
      state.joinUnavailable = true;
      state.diagnostics.push({ source: 'native-scan', code: 'SCAN_PAIR_BOUND', message: 'the appended terminal cannot be read under the fixed archive policy' });
    } else {
      // An availability failure on the TERMINAL keeps the join owed and runnable too, so the pair
      // is never silently treated as settled (which would let a completion cache look healthy).
      state.joinPending = true;
    }
    return;
  }
  const terminalCandidate = codexTerminalCandidate(terminalRecord.record);
  if (!terminalCandidate || terminalCandidate.turnId === null
      || turnKeyOf(terminalCandidate.turnId) !== terminal.turnKey || terminalCandidate.outcome !== terminal.outcome) {
    state.diagnostics.push({ source: 'native-scan', code: 'SCAN_TERMINAL_MISMATCH', message: 'appended terminal no longer decodes to the recorded outcome' });
    return;
  }
  const completed = { ...reread.candidate, start: ref.start, end: ref.end, turnKey: ref.turnKey, source: 'codex:turn-context' };
  const terminalCovered = Math.min(terminal.end + (terminal.end < append.high ? 1 : 0), append.high);
  state.latestContext = { ...ref, terminal: { ...terminal }, outcome: terminal.outcome,
    presentationEligible: !!reread.candidate.model,
    /*
     * The captured interval was evaluated gap-free through the terminal, so the proof extends over the
     * span that was actually read (its delimiter included when there is one). This is what UPGRADES an
     * accepted partial (null) proof: a clean initial suffix / noise append now carries proof of its own.
     */
    clearThrough: Math.max(terminalCovered, ref.clearThrough === null ? 0 : ref.clearThrough) };
  state.latestContextPayload = reread.payload;
  if (terminal.outcome === 'completed' && laterRank(state.completedRank, completed)) {
    state.completed = completed;
    state.completedRank = completed;
  }
}


function materializeTurnContext(state, inherited) {
  if (state.latestContext && state.latestContextPayload) {
    state.turnContext = turnContextFrom(state.latestContextPayload, state.latestContext, state);
    return;
  }
  /*
   * ONE authoritative acknowledged state. The pre-invalidation `inherited.evidence.latestContext`
   * fallback is gone: it resurrected a ref this tick had deliberately cleared, so a replaced/reopened
   * context could still be republished from the object the invalidation removed.
   */
  void inherited;
  // A bounded pair is not re-decoded for posture either (bounded mandatory identity proof already ran).
  if (boundRetained(state)) return;
  const acknowledged = state.acknowledged && state.acknowledged.latestContext;
  if (!acknowledged) return;
  const reread = rereadContext(state, acknowledged, state.read);
  if (!reread.ok) {
    state.diagnostics.push({ source: 'native-scan', code: 'SCAN_CONTEXT_UNAVAILABLE', message: 'acknowledged turn context could not be reread this tick' });
    return;
  }
  state.turnContext = turnContextFrom(reread.payload, acknowledged, state);
}


function turnContextFrom(payload, context, state) {
  const terminal = context.terminal || null;
  // The shape is lib/codex-turn-context.js's turn context, field for field: the same consumers read
  // it (lead-model-observer, read-pool's turn.effort), so a recovered context must not be a variant.
  const policy = payload.sandbox_policy;
  return {
    model: typeof payload.model === 'string' ? payload.model : typeof payload.model_id === 'string' ? payload.model_id : null,
    effort: typeof payload.effort === 'string' && payload.effort.trim() ? payload.effort.trim() : null,
    observedAtMs: context.at,
    turnId: payload.turn_id == null ? null : String(payload.turn_id),
    outcome: context.outcome,
    // A failed terminal never carries prose into the checkpoint; one safe generic sentence.
    error: terminal && terminal.outcome === 'failed' ? 'Codex reported an error' : null,
    cwd: typeof payload.cwd === 'string' ? payload.cwd : null,
    approvalPolicy: typeof payload.approval_policy === 'string' ? payload.approval_policy : null,
    sandbox: policy && typeof policy === 'object' ? {
      type: typeof policy.type === 'string' ? policy.type : null,
      networkAccess: policy.network_access === true,
      writableRoots: Array.isArray(policy.writable_roots) ? policy.writable_roots.filter((r) => typeof r === 'string') : [],
    } : null,
    allowedDomains: Array.isArray(policy && policy.allowed_domains)
      ? policy.allowed_domains.filter((d) => typeof d === 'string')
      : Array.isArray(payload.network && payload.network.allowed_domains)
        ? payload.network.allowed_domains.filter((d) => typeof d === 'string') : null,
    processGeneration: state.owner.processGeneration,
    providerSessionId: state.owner.providerSessionId,
  };
}

module.exports = {
  FATAL_UTF8, decodeStrictUtf8, refKeyOf, boundRetained, joinWorkPending, rereadContext, readParsedRange,
  contextProofAtDelivery, advanceContextProof, joinAppendedCompletion, materializeTurnContext, turnContextFrom,
};
