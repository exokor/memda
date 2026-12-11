'use strict';

// The note-maintenance engine.
//
// WHAT IT IS. A new candidate note is compared against the notes already stored and the notes the
// owner removed, and ONE model call decides an operation for each candidate: add, keep, update,
// merge, same_as_stated or removed. The engine knows NOTHING about writing rules, surfaces or text
// style — its caller supplies the prompt, the comparison (`sameText`), the proof (`verify`) and the
// effect (`apply`), so a later change can reuse it for another kind of memory note.
//
// FOUR RULES THE ENGINE ENFORCES, because a model's answer is DATA and never an instruction:
//   * nothing is executed untrusted (step c): an unknown op, an unknown target id, a target that is
//     `protected` inside an `update`/`merge`, or a malformed entry becomes `keep` and is counted
//     `rejected`;
//   * nothing new is stored without proof (step d): every `update`/`merge` text is passed to
//     `verify(text, candidate, targets)` and a text that does not verify becomes `keep`, counted
//     `rejected`;
//   * the model never supplies the text of an unverified note: for `add`, `keep`, `removed` and
//     `same_as_stated` the payload's `text`/`how_to_apply` are null, so the caller writes the
//     CANDIDATE's own words (the words it already verified) and never the model's rewording;
//   * nothing is deleted, ever: the engine has no delete op, and a note no candidate mentions is
//     not passed to `apply` at all.
//
// `apply` is the caller's effect (one note write). It is called once per accepted op, in candidate
// order, and may refuse (`{ok:false, reason}`) — a refusal is recorded, never retried here.

const MAX_REPLY_TOKENS = 2048;
const OPS = Object.freeze(['add', 'keep', 'update', 'merge', 'same_as_stated', 'removed']);
// A `merge` names the rules that say one thing: the candidate plus at least two stored rules.
const MERGE_MIN_TARGETS = 2;
const ONE_LINE_RE = /\s+/g;

function _oneLine(value) {
  return String(value === null || value === undefined ? '' : value).replace(ONE_LINE_RE, ' ').trim();
}

function _isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function _emptyOps() {
  return { add: 0, keep: 0, update: 0, merge: 0, same_as_stated: 0, removed: 0 };
}

/** The reply as an array, or null when it is not one (fences tolerated, nothing else guessed). */
function parseReply(reply) {
  const text = String(reply === null || reply === undefined ? '' : reply).trim();
  if (!text) return null;
  const attempts = [text];
  const open = text.indexOf('[');
  const close = text.lastIndexOf(']');
  if (open !== -1 && close > open) attempts.push(text.slice(open, close + 1));
  for (const attempt of attempts) {
    let parsed;
    try {
      parsed = JSON.parse(attempt);
    } catch {
      continue; // expected: not JSON on this attempt; the bracket-sliced form may still be
    }
    if (Array.isArray(parsed)) return parsed;
  }
  return null;
}

/** One prompt: the caller's instruction, then EXISTING, REMOVED and CANDIDATES as JSON lines. */
function maintenanceMessages({ prompt, existing, removed, candidates }) {
  const existingLines = existing.map((note) => JSON.stringify({
    id: String(note.id), origin: note.origin ?? null, text: _oneLine(note.text),
  }));
  const removedLines = removed.map((note) => JSON.stringify({
    id: String(note.id), text: _oneLine(note.text),
  }));
  const candidateLines = candidates.map((candidate) => JSON.stringify({
    candidate: candidate.index, text: _oneLine(candidate.text),
  }));
  const content = [
    prompt,
    '',
    'EXISTING:',
    ...(existingLines.length ? existingLines : ['[]']),
    '',
    'REMOVED:',
    ...(removedLines.length ? removedLines : ['[]']),
    '',
    'CANDIDATES:',
    ...candidateLines,
  ].join('\n');
  return [{ role: 'user', content }];
}

/** The model's decisions keyed by candidate index; an unparsable reply decides nothing. */
function decisionsByIndex(parsed) {
  const byIndex = new Map();
  for (const entry of Array.isArray(parsed) ? parsed : []) {
    if (!_isPlainObject(entry)) continue;
    const index = Number(entry.candidate);
    if (!Number.isInteger(index) || byIndex.has(index)) continue;
    byIndex.set(index, entry);
  }
  return byIndex;
}

/**
 * Validate one model decision into an op the engine may act on. Everything the model returns
 * is checked here; a decision that fails ANY check is `keep` + `rejected`.
 *
 * @returns {{op:string, targets:string[], summary:string|null, how_to_apply:string|null}|null} null
 *   when the decision is malformed (the caller counts `keep` + `rejected`).
 */
function _validateDecision(entry, { existingIds, protectedIds, removedIds }) {
  const op = typeof entry.op === 'string' ? entry.op.trim() : '';
  if (!OPS.includes(op)) return null;
  const targets = Array.isArray(entry.targets) ? entry.targets.map((id) => String(id)) : [];
  const summary = typeof entry.summary === 'string' ? entry.summary.trim() : '';
  const howToApply = typeof entry.how_to_apply === 'string' ? entry.how_to_apply : null;

  // `add`, `keep`, `removed` and `same_as_stated` store no NEW text: the words a caller may write are
  // the CANDIDATE's own (already verified by the caller before the candidate reached this engine), so
  // the model's `summary`/`how_to_apply` are dropped here and never travel to `apply`. Only `update`
  // and `merge` carry text, and only after `verify` has passed (step d).
  if (op === 'add') return { op, targets: [], summary: null, how_to_apply: null };
  if (op === 'keep') {
    // A `keep` says an existing rule already says it, so it MUST name at least one of them (the
    // caller's prompt asks it to; writing-rules.js MAINTAIN_PROMPT). A `keep` with no target names
    // nothing: it is an invalid decision, counted `rejected` like any other, never a silent drop.
    if (!targets.length || targets.some((id) => !existingIds.has(id))) return null;
    return { op, targets, summary: null, how_to_apply: null };
  }
  if (op === 'removed') {
    if (targets.length !== 1 || !removedIds.has(targets[0])) return null;
    return { op, targets, summary: null, how_to_apply: null };
  }
  if (op === 'same_as_stated') {
    if (targets.length !== 1 || !existingIds.has(targets[0])) return null;
    return { op, targets, summary: null, how_to_apply: null };
  }
  // update / merge: an id the store does not hold, or a protected note, is never trusted.
  if (!targets.length || targets.some((id) => !existingIds.has(id))) return null;
  if (targets.some((id) => protectedIds.has(id))) return null;
  if (op === 'merge' && targets.length < MERGE_MIN_TARGETS) return null;
  // A rewritten note MUST carry its new text: a blank `update`/`merge` says nothing to store.
  if (!summary) return null;
  return { op, targets, summary, how_to_apply: howToApply };
}

/**
 * Maintain any set of notes.
 *
 * @param {object} args
 * @param {Array<{id:string, origin?:string, text:string, protected?:boolean}>} args.existing
 * @param {Array<{id:string, text:string}>} args.removed rules the owner removed (bounded; newest first)
 * @param {Array<{text:string}>} args.candidates
 * @param {(a:string, b:string) => boolean} args.sameText equality of two note texts
 * @param {(messages:Array<object>, options:object) => Promise<string>} args.complete the model seam
 * @param {string|Function} args.prompt the instruction (or a message builder)
 * @param {(text:string, candidate:object, targets:Array<string>) => Promise<{ok:boolean, basis?:object}>} args.verify
 * @param {(op:object) => any} args.apply the caller's effect, called once per accepted op; its
 *   payload is `{op, candidate, targets, text, how_to_apply, basis}`, where `text` is non-null ONLY
 *   for a verified `update`/`merge` — for every other op the caller writes the candidate's own words
 * @param {object} [args.log]
 * @returns {Promise<{ops:object, rejected:number, applied:Array<object>}>}
 */
async function maintainNotes({
  existing = [], removed = [], candidates = [], sameText, complete, prompt, verify, apply, log = console,
} = {}) {
  const ops = _emptyOps();
  const applied = [];
  let rejected = 0;

  const existingList = Array.isArray(existing) ? existing.filter(_isPlainObject) : [];
  const removedList = Array.isArray(removed) ? removed.filter(_isPlainObject) : [];
  const candidateList = Array.isArray(candidates) ? candidates.filter(_isPlainObject) : [];
  const existingIds = new Set(existingList.map((note) => String(note.id)));
  const protectedIds = new Set(existingList.filter((note) => note.protected === true).map((note) => String(note.id)));
  const removedIds = new Set(removedList.map((note) => String(note.id)));

  const equals = typeof sameText === 'function' ? sameText : (a, b) => String(a) === String(b);

  // (a) a candidate an existing note already says is a `keep`, with no model call at all.
  const pending = [];
  for (let index = 0; index < candidateList.length; index += 1) {
    const candidate = candidateList[index];
    const text = _oneLine(candidate.text);
    const twin = existingList.find((note) => equals(_oneLine(note.text), text));
    if (twin) {
      ops.keep += 1;
      continue;
    }
    pending.push({ index: index + 1, text: candidate.text, candidate });
  }

  if (pending.length) {
    const messages = typeof prompt === 'function'
      ? prompt({ existing: existingList, removed: removedList, candidates: pending })
      : maintenanceMessages({ prompt, existing: existingList, removed: removedList, candidates: pending });

    let reply = null;
    try {
      reply = await complete(messages, { maxTokens: MAX_REPLY_TOKENS });
    } catch (err) {
      // REPORT: a transport failure decides nothing; every pending candidate is a `keep` + rejected.
      reply = null;
      if (log && typeof log.warn === 'function') {
        log.warn(`[note-maintenance] model call failed: ${err && err.message ? err.message : err}`);
      }
    }
    const decisions = decisionsByIndex(parseReply(reply));

    for (const item of pending) {
      const entry = decisions.get(item.index);
      const decision = entry ? _validateDecision(entry, { existingIds, protectedIds, removedIds }) : null;
      if (!decision) {
        ops.keep += 1;
        rejected += 1;
        continue;
      }

      // (d) a rewritten text is only accepted with proof.
      let basis;
      if (decision.op === 'update' || decision.op === 'merge') {
        let verdict = null;
        try {
          verdict = await verify(decision.summary, item.candidate, decision.targets);
        } catch (err) {
          // REPORT: a failed proof is not a proof; the rewrite is dropped, counted rejected.
          verdict = null;
          if (log && typeof log.warn === 'function') {
            log.warn(`[note-maintenance] verify failed: ${err && err.message ? err.message : err}`);
          }
        }
        if (!_isPlainObject(verdict) || verdict.ok !== true) {
          ops.keep += 1;
          rejected += 1;
          continue;
        }
        basis = verdict.basis;
      }

      ops[decision.op] += 1;
      // (e) `apply` in order, once per accepted op. `removed` writes nothing by construction.
      const outcome = await apply({
        op: decision.op,
        candidate: item.candidate,
        targets: decision.targets,
        text: decision.summary,
        how_to_apply: decision.how_to_apply,
        basis,
      });
      applied.push({
        op: decision.op,
        targets: decision.targets,
        ok: !(_isPlainObject(outcome) && outcome.ok === false),
        reason: _isPlainObject(outcome) && typeof outcome.reason === 'string' ? outcome.reason : null,
        id: _isPlainObject(outcome) && typeof outcome.id === 'string' ? outcome.id : null,
      });
    }
  }

  return { ops, rejected, applied };
}

module.exports = {
  maintainNotes,
  parseReply,
  maintenanceMessages,
  MAX_REPLY_TOKENS,
  MERGE_MIN_TARGETS,
  OPS,
};
