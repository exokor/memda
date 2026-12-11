'use strict';

//
// The worker-side half of the typing-interaction trace. Extracted out of
// lib/headless-term-service.js -- that file is frozen at its file-size ratchet ceiling -- so the
// 'feed' handler, the mirror-write callback and the state-sync settle/emit path can all reuse ONE
// bounded accumulator + ONE postTransport shape instead of three ad hoc copies.
//
// The mirror entry's `state.pendingTypingInteractionIds` (see headless-term-service.js's
// getOrCreate) is the "mirror.pendingInteractionIds" described below: appended to by
// every 'feed' op that carries `interactionIds`, read by the mirror-written/emit-offered/
// emit-refused stamps below, and cleared by the caller once a frame actually ships for them
// (see _stateSyncOnMirrorWrite's emitSettled in headless-term-service.js).

const PENDING_IDS_LIMIT = 24;

// Merge `incoming` interactionIds onto `existing`, de-duplicated, bounded to `limit` (oldest
// dropped first -- the same "keep the most recent N" policy as every other bounded map in the
// typing-trace family, e.g. lib/typing-interaction-trace.js's ROLLUP_BUCKET_CAP).
function mergePendingInteractionIds(existing, incoming, limit = PENDING_IDS_LIMIT) {
  const ids = Array.isArray(existing) ? existing : [];
  const next = Array.isArray(incoming) ? incoming : [];
  if (!next.length) return ids;
  const merged = Array.from(new Set([...ids, ...next.map(String)]));
  return merged.slice(-limit);
}

// Keep the per-id
// inputSeq map to exactly the ids `pending` still carries, oldest dropped first, capped at
// `limit` -- the same "keep the most recent N" policy mergePendingInteractionIds applies to the
// id list itself, so the two can never drift apart.
function prunePendingInputSeqs(byId, pending, limit = PENDING_IDS_LIMIT) {
  for (const id of Array.from(byId.keys())) {
    if (!pending.includes(id)) byId.delete(id);
  }
  while (byId.size > limit) byId.delete(byId.keys().next().value);
  return byId;
}

// Post ONE 'typing-stage' message covering every id currently pending for this session -- the
// STAGES store's note() (lib/typing-interaction-trace.js) fans it out per-interactionId and is
// idempotent per (interactionId, stage), so calling this more than once for the same boundary is
// always safe. No-ops when there is nothing pending (the overwhelmingly common case: most
// interactions are emitted immediately and never see any of these four stages).
function noteWorkerTypingStage(postTransport, sessionId, interactionIds, stage, extra = {}) {
  const ids = Array.isArray(interactionIds) ? interactionIds.slice(0, PENDING_IDS_LIMIT) : [];
  if (!ids.length || typeof postTransport !== 'function') return;
  postTransport({
    type: 'typing-stage', sessionId, stage, at: Date.now(), interactionIds: ids, ...extra,
  });
}

// --- Shadow echo matchers -----------------------------------------------------------
// (two per-key matchers, shadow-only, OPTIONAL stages) -- most existing stages are
// "first X after the key", not that key's echo -- e.g. pty-output lands 0-3 ms after
// pty-written in most retained slow rows, which no agent CLI can do).
//
// Prior art, both rules copied as-is:
//   - echo-bytes = VS Code terminal typeahead's rule: the predicted char is "eaten" out of
//     the incoming BYTE STREAM once SGR/escape sequences are skipped
//     (terminalTypeAheadAddon.ts, `input.eatChar(this._char)`).
//   - echo-cell = mosh's rule: a prediction is confirmed only when "a letter we hypothesized
//     to appear in a particular cell did appear there" (mosh paper, USENIX ATC'12).
//
// Both stamps are per-key (ONE interactionId), shadow-only: nothing reads them as truth and
// no existing stage changes meaning (that decision comes later, on these numbers).
const ECHO_PREDICTION_CAP = 24;
// A prediction that neither matcher confirmed within this window is dropped -- the CLI
// may echo arbitrarily late, but a stale prediction can only ever produce a false positive
// against a later, unrelated redraw.
const ECHO_PREDICTION_TTL_MS = 10_000;

// One grapheme, at most 4 UTF-8 bytes, no C0 control / ESC / DEL -- the input class that
// can be predicted at all. This is also what server.js uses to decide whether a keystroke
// carries an `echo` payload; it lives here so server.js stays at its file-size ratchet.
const _echoSegmenter = new Intl.Segmenter();
function isSingleGraphemeEcho(data) {
  if (typeof data !== 'string' || !data) return false;
  if (Buffer.byteLength(data, 'utf8') > 4) return false;
  if (/[\x00-\x1f\x7f]/.test(data)) return false;
  let count = 0;
  for (const _segment of _echoSegmenter.segment(data)) {
    count += 1;
    if (count > 1) return false;
  }
  return count === 1;
}

// The byte matcher must look at what the CLI actually printed, not at the escape
// sequences around it. Strip CSI (`ESC [ ... final`), OSC (`ESC ] ... BEL | ESC \`) and any
// other two-byte `ESC x`, leaving only the printable text.
function stripEscapeSequences(text) {
  const source = String(text ?? '');
  let out = '';
  let index = 0;
  while (index < source.length) {
    if (source[index] !== '\x1b') {
      out += source[index];
      index += 1;
      continue;
    }
    const next = source[index + 1];
    if (next === '[') {
      let end = index + 2;
      // ECMA-48 CSI: parameter/intermediate bytes are 0x20-0x3f, the final byte is 0x40-0x7e.
      while (end < source.length) {
        const code = source.charCodeAt(end);
        if (code >= 0x40 && code <= 0x7e) break;
        end += 1;
      }
      index = end + 1;
    } else if (next === ']') {
      let end = index + 2;
      while (end < source.length && source[end] !== '\x07'
        && !(source[end] === '\x1b' && source[end + 1] === '\\')) {
        end += 1;
      }
      if (end >= source.length) index = source.length;
      else index = source[end] === '\x07' ? end + 1 : end + 2;
    } else if (next === undefined) {
      index = source.length;
    } else {
      index += 2;
    }
  }
  return out;
}

// Called from the 'note-input' handler (headless-term-service.js). Merges the incoming
// interactionIds exactly like the inline block it replaces, then -- when the keystroke carries
// a single-grapheme `echo` -- records where the CLI's echo SHOULD land from here: the cursor
// cell of the mirror at this instant, in the buffer that is active at this instant.
function armEchoPrediction(entry, msg) {
  if (!entry || !entry.state || !msg) return;
  if (Array.isArray(msg.interactionIds) && msg.interactionIds.length) {
    entry.state.pendingTypingInteractionIds = mergePendingInteractionIds(
      entry.state.pendingTypingInteractionIds, msg.interactionIds,
    );
    entry.state.typingIdsAwaitingFeed = true;
    // Remember each pending id's OWN inputSeq here, so emitSettled can tell "the
    // offered frame did not yet contain this key's echo" apart from "worker->main delivery or
    // main-thread queueing" (a split the current stamps cannot make).
    // Earliest seq wins for an id seen twice; the Math.max(0, ...) normalization is the same one
    // headless-term-service.js's 'note-input' handler applies to msg.inputSeq.
    const inputSeq = Math.max(0, Number(msg.inputSeq) || 0);
    const seqById = entry.state.pendingTypingInputSeqById instanceof Map
      ? entry.state.pendingTypingInputSeqById
      : new Map();
    for (const rawId of msg.interactionIds) {
      const id = String(rawId);
      if (!seqById.has(id) || inputSeq < seqById.get(id)) seqById.set(id, inputSeq);
    }
    entry.state.pendingTypingInputSeqById = prunePendingInputSeqs(
      seqById, entry.state.pendingTypingInteractionIds,
    );
  }
  const echo = msg.echo;
  if (!echo || !echo.interactionId || typeof echo.char !== 'string' || !echo.char) return;
  const buf = entry.term?.buffer?.active;
  if (!buf) return;
  if (!Array.isArray(entry.state.echoPredictions)) entry.state.echoPredictions = [];
  const predictions = entry.state.echoPredictions;
  predictions.push({
    interactionId: String(echo.interactionId),
    char: echo.char,
    row: buf.baseY + buf.cursorY,
    col: buf.cursorX,
    bufferType: buf.type,
    armedAt: Date.now(),
    bytes: false,
    cell: false,
  });
  // Bound: never more than 24 pending, oldest dropped first.
  while (predictions.length > ECHO_PREDICTION_CAP) predictions.shift();
  return predictions;
}

// Called once per applied NON-seed feed (headless-term-service.js's feed onApplied).
// Each matcher stamps AT MOST ONCE per prediction, for that prediction's single id only --
// never the session's whole pending set (that is the misattribution this shadows).
function matchEchoPredictions(postTransport, sessionId, entry, data, now = Date.now()) {
  const predictions = entry?.state?.echoPredictions;
  if (!Array.isArray(predictions) || !predictions.length) return;
  const text = stripEscapeSequences(data);
  const buf = entry.term?.buffer?.active;
  const kept = [];
  for (const prediction of predictions) {
    if (!prediction.bytes && prediction.char && text.includes(prediction.char)) {
      prediction.bytes = true;
      noteWorkerTypingStage(postTransport, sessionId, [prediction.interactionId], 'echo-bytes');
    }
    if (!prediction.cell && buf && buf.type === prediction.bufferType) {
      const line = buf.getLine(prediction.row);
      if (line?.getCell(prediction.col)?.getChars() === prediction.char) {
        prediction.cell = true;
        noteWorkerTypingStage(postTransport, sessionId, [prediction.interactionId], 'echo-cell');
      }
    }
    // Drop when both matchers hit, or past the 10 s window.
    if (prediction.bytes && prediction.cell) continue;
    if (now - prediction.armedAt > ECHO_PREDICTION_TTL_MS) continue;
    kept.push(prediction);
  }
  entry.state.echoPredictions = kept;
}

// Called from headless-term-service.js's emitSettled ONLY after
// _stateSyncEmitter.onMirrorUpdated returned `sent` -- the frame that just shipped is the first
// one that could carry these keys' echoes, so stamp `frame-posted` for exactly the pending ids
// the frame's `echoedThroughSeq` already covers (recorded inputSeq >= 1 AND <= offeredEchoSeq).
// An id with NO recorded seq is treated as echoed, which preserves the earlier blanket clear.
// Returns the ids that remain un-echoed (recorded seq > offeredEchoSeq) so the caller can keep
// only those pending -- that is what makes `emit-offered -> frame-posted` readable as "the
// offered frame DID contain this key's echo" versus "the frame lacked it" instead of collapsing
// both into one delivery gap.
function noteFramePostedForEchoed(postTransport, sessionId, entry, offeredEchoSeq) {
  const pending = Array.isArray(entry?.state?.pendingTypingInteractionIds)
    ? entry.state.pendingTypingInteractionIds
    : [];
  const seqById = entry?.state?.pendingTypingInputSeqById;
  const covering = Math.max(0, Number(offeredEchoSeq) || 0);
  const echoedIds = [];
  const remaining = [];
  for (const rawId of pending) {
    const id = String(rawId);
    const seq = seqById instanceof Map && seqById.has(id) ? Number(seqById.get(id)) : 0;
    if (seq > covering) remaining.push(id);
    else echoedIds.push(id);
  }
  noteWorkerTypingStage(postTransport, sessionId, echoedIds, 'frame-posted', { offeredEchoSeq: covering });
  // The echoed ids are delivered; only the un-echoed ones stay pending (and keep their seq).
  if (seqById instanceof Map) {
    for (const id of echoedIds) seqById.delete(id);
  }
  return remaining;
}

module.exports = {
  mergePendingInteractionIds,
  noteWorkerTypingStage,
  noteFramePostedForEchoed,
  PENDING_IDS_LIMIT,
  isSingleGraphemeEcho,
  armEchoPrediction,
  matchEchoPredictions,
  ECHO_PREDICTION_CAP,
};
