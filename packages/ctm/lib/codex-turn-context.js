'use strict';

// The latest `turn_context` record of one Codex thread's rollout, WITH its own timestamp and the
// OUTCOME of that turn: the
// lead-model switch settles only on a turn observed after the relaunch, so it needs when the turn
// happened, not when the file was last touched (a resume or a token_count line also bumps the
// mtime). Codex writes `turn_context` BEFORE the API call, so the record alone does not prove the
// model ran: a refused model still leaves a
// `turn_context`, followed by an `event_msg` `task_complete` that carries an `error`. The outcome
// is therefore read from the records AFTER the turn_context. Runs in the read-pool worker
// (workers/read-pool-worker.js resolveAgentModels, wantTurnContext), never on the main loop.
// Exact thread id only: never another thread's record.
//
// Returns { model, effort, observedAtMs, turnId, outcome, error, cwd, approvalPolicy, sandbox,
// allowedDomains } or null. effort is the turn's
// reasoning effort (payload.effort, omitted by Codex when unset -> null).
// model is null when the record carries no model (the record is still the posture
// evidence). sandbox is { type, networkAccess, writableRoots } from payload.sandbox_policy, or
// null when that key is absent; allowedDomains is payload.sandbox_policy.allowed_domains, or
// payload.network.allowed_domains, or null. cwd/approvalPolicy are the turn's own values, null
// when absent.
// observedAtMs is 0 when the
// record carries no usable timestamp, which the switch service treats as "cannot settle".
// outcome is 'completed' (task_complete without error), 'failed' (task_complete with error; `error`
// is one human sentence), 'aborted' (turn_aborted) or 'pending' (no outcome record yet).

const { findCodexSessionFilesByFilename } = require('./session-history');
const transcriptSource = require('./transcript-source');
const { homeDir: homeDirectory } = require('@memda/shared/platform/fs-path.js');

// TAIL_BYTES is the FIRST block of the reverse scan (today's window, unchanged behaviour
// when the record is there); SCAN_BLOCK_BYTES is every later block; SCAN_CAP_BYTES is the hard
// bound (1.5 × the 40.98 MB measured max distance, rounded up to a power of two).
const TAIL_BYTES = 512 * 1024;
const SCAN_BLOCK_BYTES = 1024 * 1024;
const SCAN_CAP_BYTES = 64 * 1024 * 1024;

// A cap hit is REPORTed once per path per process (one warn line, never a result field).
const _warnedPaths = new Set();

const ERROR_CAP = 200;

// payload.error.message is often a JSON document ({"type":"error","error":{"message":"..."}}):
// show the inner sentence, never the raw envelope.
function errorSentence(error) {
  let text = typeof error === 'string' ? error : error && error.message;
  if (typeof text === 'string') {
    try {
      const parsed = JSON.parse(text);
      const inner = parsed && ((parsed.error && parsed.error.message) || parsed.message);
      if (typeof inner === 'string') text = inner;
    } catch (parseError) {
      // expected: the message is already a plain sentence, not a JSON envelope
      void parseError;
    }
  }
  const sentence = typeof text === 'string' ? text.trim().slice(0, ERROR_CAP) : '';
  return sentence || 'Codex reported an error';
}

// The outcome of the turn that starts at lines[from]: the first task_complete / turn_aborted after
// it that is not provably another turn's (both carry a turn id and they differ).
function outcomeAfter(lines, from, turnId) {
  for (let j = from; j < lines.length; j += 1) {
    const line = lines[j];
    if (!line || (line.indexOf('"task_complete"') === -1 && line.indexOf('"turn_aborted"') === -1)) continue;
    try {
      const rec = JSON.parse(line);
      const payload = rec?.payload;
      if (rec?.type !== 'event_msg' || !payload) continue;
      if (payload.type !== 'task_complete' && payload.type !== 'turn_aborted') continue;
      if (turnId && payload.turn_id && String(payload.turn_id) !== turnId) continue;
      if (payload.type === 'turn_aborted') return { outcome: 'aborted', error: null };
      if (payload.error) return { outcome: 'failed', error: errorSentence(payload.error) };
      return { outcome: 'completed', error: null };
    } catch (error) {
      // expected: a partial/malformed line while the CLI is mid-write; keep scanning forwards
      void error;
    }
  }
  return { outcome: 'pending', error: null };
}

function scanLastTurnContext(raw) {
  const lines = String(raw || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line || line.indexOf('"turn_context"') === -1) continue;
    try {
      const rec = JSON.parse(line);
      if (rec?.type !== 'turn_context') continue;
      // A turn_context record is the lead-posture
      // evidence (sandbox_policy/approval_policy/cwd) even when the model is absent -- a
      // record without a model is no longer skipped, it just carries model:null. The
      // model-bearing consumers already require turn.model (lead-model-observer's
      // turnObservationFrom) or read a different field (read-pool's turn.effort), so a null
      // model degrades those to "nothing observed" instead of dropping the whole record.
      const model = rec.payload?.model || rec.payload?.model_id;
      const at = typeof rec.timestamp === 'string' ? Date.parse(rec.timestamp) : NaN;
      const turnId = rec.payload?.turn_id ? String(rec.payload.turn_id) : null;
      const policy = rec.payload?.sandbox_policy;
      const domains = Array.isArray(policy?.allowed_domains)
        ? policy.allowed_domains.filter((d) => typeof d === 'string')
        : (Array.isArray(rec.payload?.network?.allowed_domains)
          ? rec.payload.network.allowed_domains.filter((d) => typeof d === 'string')
          : null);
      return {
        model: model ? String(model) : null,
        effort: typeof rec.payload?.effort === 'string' && rec.payload.effort.trim() ? rec.payload.effort.trim() : null,
        observedAtMs: Number.isFinite(at) ? at : 0,
        turnId,
        ...outcomeAfter(lines, i + 1, turnId),
        cwd: typeof rec.payload?.cwd === 'string' ? rec.payload.cwd : null,
        approvalPolicy: typeof rec.payload?.approval_policy === 'string' ? rec.payload.approval_policy : null,
        sandbox: policy && typeof policy === 'object' ? {
          type: typeof policy.type === 'string' ? policy.type : null,
          networkAccess: policy.network_access === true,
          writableRoots: Array.isArray(policy.writable_roots) ? policy.writable_roots.filter((r) => typeof r === 'string') : [],
        } : null,
        allowedDomains: domains,
      };
    } catch (error) {
      // expected: a partial/malformed trailing line while the CLI is mid-write; keep scanning backwards
      void error;
    }
  }
  return null;
}

// A bounded reverse scan up to capBytes (default today's TAIL_BYTES window), never a
// whole-file read. Blocks are read BACKWARDS from EOF through transcriptSource.readTranscriptRangeSync
// only (the transcript-open lint gate owns that seam): the first block is TAIL_BYTES (today's fast
// path), later blocks SCAN_BLOCK_BYTES, stopping when the newest turn_context is found, the file
// start is reached, or capBytes bytes are consumed. GNU-tail line handling: a block's bytes up to
// and including its first newline are a TORN line -- they are never decoded or scanned on their
// own; the next block's end moves FORWARD to include them, so the whole line is re-read as the
// tail of the next block and decoded whole there (a multi-byte UTF-8 character split across a
// block boundary is therefore never corrupted). A line longer than the whole block (no newline
// in it) is likewise left for a GROWN next read. `consumed` counts BYTES read (end - start of
// each range read), matching the byte cap. With capBytes = TAIL_BYTES behaviour equals today's:
// a file ≤ 512 KiB is read whole in one range read; a larger file yields the 512 KiB tail minus
// its torn first line. A cap hit is REPORTed (one console.warn per path per process) and the
// caller fails toward confinement -- it is never a result field.
// The cap-hit REPORT: one warn line per path per process, ONLY on a deep scan
// (limit > TAIL_BYTES) -- see the comment above.
function reportCapHit(filePath, view, limit) {
  if (limit > TAIL_BYTES && !_warnedPaths.has(filePath)) {
    _warnedPaths.add(filePath);
    console.warn(`[codex-turn-context] no turn_context within ${Math.round(limit / (1024 * 1024))} MiB of EOF (size=${view.size}) path=${filePath}`);
  }
  return null;
}

function lastTurnContextFromFile(filePath, { capBytes = TAIL_BYTES } = {}) {
  const view = transcriptSource.statTranscriptSync(filePath);
  if (!view.exists) return null;
  const limit = Math.max(0, Math.floor(Number(capBytes) || 0));
  if (view.size <= Math.min(limit, TAIL_BYTES)) {
    // Today's whole-file fast path: one range read of the whole (small) file, no torn line.
    return scanLastTurnContext(transcriptSource.readTranscriptRangeSync(filePath, 0, view.size).toString('utf8'));
  }
  let end = view.size;
  let later = ''; // decoded complete lines already scanned: outcomeAfter needs the records after the turn
  let consumed = 0; // BYTES read so far (end - start of each range read) -- the cap is a byte cap
  let first = true;
  let grow = 0; // extra bytes added to later blocks when a single line exceeded the block
  while (end > 0) {
    const blockLen = (first ? Math.min(TAIL_BYTES, limit) : SCAN_BLOCK_BYTES) + grow;
    first = false;
    const start = Math.max(0, end - blockLen);
    const buf = transcriptSource.readTranscriptRangeSync(filePath, start, end);
    consumed += end - start;
    if (start === 0) {
      // The file start: everything from 0 to end is one whole window (any earlier torn line is
      // its tail), decode and scan it all.
      const rec = scanLastTurnContext(buf.toString('utf8') + later);
      if (rec) return rec;
      return null;
    }
    const nl = buf.indexOf(0x0a);
    // No complete line in this block -- no newline at all, or the only newline is the block's
    // last byte: the whole block is the head of one line longer than the block. Scanning it
    // would decode a torn line; instead leave `end` unchanged and grow the next read by one
    // block so the line is captured whole. The cap still bounds the total (consumed keeps
    // accumulating, checked right here -- each retry re-reads real bytes).
    const nextEnd = nl < 0 ? end : start + nl + 1;
    if (nextEnd >= end) {
      if (consumed >= limit) return reportCapHit(filePath, view, limit);
      grow += SCAN_BLOCK_BYTES;
      continue;
    }
    const text = buf.subarray(nl + 1).toString('utf8');
    if (text.indexOf('"turn_context"') !== -1) {
      const rec = scanLastTurnContext(text + later);
      if (rec) return rec;
    }
    // outcomeAfter only walks the lines AFTER the record, so the retained text stays bounded
    // (the last 2 * SCAN_BLOCK_BYTES is far more than any single turn's outcome records).
    later = text + later;
    if (later.length > 2 * SCAN_BLOCK_BYTES) later = later.slice(-2 * SCAN_BLOCK_BYTES);
    // The torn first line (bytes [0, nl+1) of this block) is re-read WHOLE, as bytes, at the
    // tail of the next block: end moves forward to start + nl + 1.
    end = nextEnd;
    if (consumed >= limit && end > 0) return reportCapHit(filePath, view, limit);
  }
  return null;
}

// A resume can leave the newest turn in a different rollout file of the same thread, so every
// file is scanned and the turn_context with the greatest observedAtMs wins.
function getCodexLastTurnContext(threadId, homeDir = homeDirectory(), { capBytes } = {}) {
  if (!threadId) return null;
  let best = null;
  try {
    for (const filePath of findCodexSessionFilesByFilename(threadId, null, homeDir)) {
      const found = capBytes === undefined
        ? lastTurnContextFromFile(filePath)
        : lastTurnContextFromFile(filePath, { capBytes });
      if (found && (!best || found.observedAtMs > best.observedAtMs)) best = found;
    }
  } catch (error) {
    // expected: an unreadable rollout degrades to "no turn observed yet"; the request stays awaiting_turn
    void error;
  }
  return best;
}

module.exports = { getCodexLastTurnContext, scanLastTurnContext, lastTurnContextFromFile, TAIL_BYTES, SCAN_BLOCK_BYTES, SCAN_CAP_BYTES };
