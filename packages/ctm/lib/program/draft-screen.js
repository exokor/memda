'use strict';

// The DRAFT
// fact is confirmed against the SCREEN.
//
// Why this module exists (the measured failure). lib/owner-hold.js#draftOpen has exactly one
// writer — the raw PTY input path (`noteRawInput`) — and any raw byte other than CR/LF, Ctrl-C, a lone
// Esc or Ctrl-U OPENS a draft that only a submit or one of those clears. But the terminal itself sends
// bytes the owner never typed: a focus report (`\x1b[I`/`\x1b[O`), DA1 (`\x1b[?1;2c`), DA2, a cursor
// position report (`\x1b[12;40R`), DECRQM (`\x1b[?2026;2$y`) and OSC 11 all arrive as raw input. PageUp
// (`\x1b[5~`) and ArrowUp (`\x1b[A`) — real keystrokes that move the composer cursor without typing —
// do the same. Any one of them opens a draft that then holds the program-event drain as `user_driving`
// until the owner presses Enter, which is the long held push this change ends.
//
// The fix is NOT to relax the draft rule (the rule is what stops CTM typing over the owner's unsent text).
// It is to CONFIRM the draft against the one authority that cannot lie: the composer line itself. When
// the drain holds a row for a target it asks for a screen check — at most once per `minGapMs` per
// target — and clears the draft only when the composer is the prompt glyph with nothing after it. If
// the composer shows text, the provider is not Claude Code, or the screen cannot be read, the draft
// stays (FAIL CLOSED: a held push is the cheap failure, a spliced prompt is not).

/** At most one screen check per target per this window. */
const DRAFT_CHECK_MIN_GAP_MS = 30_000;

// The Claude Code composer glyph and the composer rule below it (`❯ …` / `──────`).
const PROMPT_GLYPH = '❯'; // ❯ U+276F
const COMPOSER_RULE = '─'; // ─ U+2500

function trimStart(text) {
  return String(text === undefined || text === null ? '' : text).replace(/^\s+/, '');
}

/**
 * The composer text a Claude Code viewport shows, read off the screen.
 *
 * The composer is the LAST row whose content starts with the prompt glyph AND which is immediately
 * followed (skipping blank rows) by the composer rule row. `''` means the composer is empty — the
 * draft the raw input opened was never typed over; any other string is what the owner really has
 * unsent, so the draft must stand.
 *
 * @param {string[]|string} lines viewport rows (a single string is split on '\n').
 * @param {string} providerId the session's provider id — only `'claude-code'` has this composer.
 * @returns {string|null} the composer text after the glyph (`''` = empty); null when it cannot be told.
 */
function composerTextFromScreen(lines, providerId) {
  if (providerId !== 'claude-code') return null;
  const rows = Array.isArray(lines)
    ? lines.map((row) => String(row))
    : String(lines === undefined || lines === null ? '' : lines).split('\n');
  let found = null;
  for (let i = 0; i < rows.length; i += 1) {
    const content = trimStart(rows[i]);
    if (!content.startsWith(PROMPT_GLYPH)) continue;
    let next = i + 1;
    while (next < rows.length && String(rows[next]).trim() === '') next += 1;
    if (next >= rows.length || !trimStart(rows[next]).startsWith(COMPOSER_RULE)) continue;
    found = content.slice(PROMPT_GLYPH.length).trim();
  }
  return found;
}

/**
 * Normalise a `readComposer` answer to `{read, branch, text}` — the shape the
 * diagnostic record is built from. Two accepted shapes: the long-standing bare `string`/`''`/`null`,
 * and the richer object `{read, branch, text}` events-wiring now threads.
 * @param {unknown} result
 * @returns {{read:string, branch:string, text:string|null}}
 */
function normalizeRead(result) {
  if (result && typeof result === 'object') {
    return {
      read: result.read === undefined || result.read === null ? 'ok' : String(result.read),
      branch: result.branch === undefined || result.branch === null ? '' : String(result.branch),
      text: result.text === undefined || result.text === null ? null : String(result.text),
    };
  }
  if (result === null || result === undefined) return { read: 'none', branch: 'no_composer', text: null };
  return { read: 'ok', branch: 'composer', text: String(result) };
}

/** The outcome a reader names — NEVER the composer text, only its class and length. */
function outcomeOf(parsed) {
  const composer = parsed.text === null ? 'none' : (parsed.text === '' ? 'empty' : 'text');
  return { read: parsed.read, branch: parsed.branch, composer, text_len: parsed.text === null ? 0 : parsed.text.length };
}

/**
 * The rate-limited screen check the drain asks for when it holds a row as `user_driving`.
 *
 * `requestDraftCheck(target)` reads the target's composer through `readComposer(target)` (async,
 * resolving to a string/`''`/null, or to `{read, branch, text}`) and, only when the answer is exactly
 * `''`, calls `clearDraft(target)` so the next drain tick can deliver. It is quiet about every other
 * answer — text, null, a rejected read — because a hold is the safe outcome.
 *
 * Diagnostics: every screen-check outcome `{read, branch, composer, text_len}` is
 * RECORDED — never the composer text — but only when it DIFFERS from the previous outcome for that
 * target. The row goes to `deps.recordDiagnostic(target, event, details)` when the caller threads one (the
 * production db-module writer, events-wiring.js#createComposerScreenCheck); with no writer the module
 * falls back to one `console.error('[program-events] draft check …')` line per change (a FAILED read
 * keeps the line the established failure path already wrote). Each record also carries the open draft's
 * `{opened_at_ms, open_class}` from `draftInfoOf`, or null.
 *
 * Never throws: a synchronous throw or a rejected promise from `readComposer` is RECORDED with the
 * target's id8 and otherwise ignored.
 *
 * @param {object} deps
 * @param {(target:string) => (string|null|{read?:string, branch?:string, text?:string|null}|Promise<unknown>)} deps.readComposer
 * @param {(target:string) => any} [deps.clearDraft]
 * @param {(target:string, event:string, details:object) => any} [deps.recordDiagnostic] the session-diagnostic writer
 * @param {(target:string) => ({opened_at_ms:number, open_class:string}|null)} [deps.draftInfoOf]
 * @param {() => number} [deps.now] the clock, injectable so the 30 s window needs no wall clock.
 * @param {number} [deps.minGapMs]
 * @returns {(target:string) => (Promise<void>|undefined)}
 */
function createDraftCheck({
  readComposer, clearDraft, recordDiagnostic, draftInfoOf, now = Date.now, minGapMs = DRAFT_CHECK_MIN_GAP_MS,
} = {}) {
  const lastAt = new Map(); // target -> ms of its last screen check
  const lastOutcome = new Map(); // target -> the outcome key last RECORDED for it (dedup)

  /** Record an outcome, once per change per target. Line shape for a failure is unchanged. */
  function record(id, outcome, error) {
    const key = `${outcome.read}|${outcome.branch}|${outcome.composer}|${outcome.text_len}`;
    if (lastOutcome.get(id) === key) return; // Only a CHANGE for this target is recorded
    lastOutcome.set(id, key);
    let draft = null;
    if (typeof draftInfoOf === 'function') {
      try { draft = draftInfoOf(id) || null; } catch { draft = null; /* expected: a draft-info fault must not lose the outcome */ }
    }
    if (typeof recordDiagnostic === 'function') {
      try {
        const result = recordDiagnostic(id, 'draft-check', {
          read: outcome.read, branch: outcome.branch, composer: outcome.composer, text_len: outcome.text_len, draft,
        });
        if (result && typeof result.then === 'function') result.then(undefined, () => { /* expected: the diagnostic row is best-effort; a rejected write never fails the check */ });
      } catch {
        /* expected: the diagnostic row is best-effort — a writer fault never fails the check */
      }
      return;
    }
    // No writer reachable: one console.error line per change. A FAILED read keeps the line the
    // established failure path already wrote, so its reader (attention-contract) is unchanged.
    if (outcome.read === 'failed') {
      console.error(`[program-events] draft check failed target=${id.slice(0, 8)}: ${(error && error.message) || error}`);
      return;
    }
    console.error(`[program-events] draft check target=${id.slice(0, 8)} read=${outcome.read} branch=${outcome.branch} composer=${outcome.composer} text_len=${outcome.text_len}`);
  }

  return function requestDraftCheck(target) {
    const id = String(target === undefined || target === null ? '' : target);
    if (!id || typeof readComposer !== 'function') return undefined;
    const at = Number(now());
    const previous = lastAt.get(id);
    if (previous !== undefined && at - previous < minGapMs) return undefined; // at most one check per window
    lastAt.set(id, at);
    let answer;
    try {
      answer = readComposer(id);
    } catch (error) {
      record(id, { read: 'failed', branch: 'read_error', composer: 'none', text_len: 0 }, error);
      return undefined;
    }
    return Promise.resolve(answer).then(
      (result) => {
        const outcome = outcomeOf(normalizeRead(result));
        record(id, outcome);
        if (outcome.composer === 'empty' && typeof clearDraft === 'function') clearDraft(id);
      },
      (error) => record(id, { read: 'failed', branch: 'read_error', composer: 'none', text_len: 0 }, error),
    );
  };
}

module.exports = { composerTextFromScreen, createDraftCheck, DRAFT_CHECK_MIN_GAP_MS };
