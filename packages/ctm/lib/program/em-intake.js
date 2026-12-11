'use strict';

// The INTAKE half of the
// lane-or-here decision. The rule is "a work skill typed into an EM session gets the decision line at
// intake — before any work starts", which is the one moment an advisory line can still change what
// happens: once the EM has started doing the work in its own session, the question is already answered.
//
// TWO NAMES, ONE RULE.
//   * `emIntakeLine(ctmSessionId, prompt, deps)` — the module's whole answer: the line when the
//     session's program role is `em` AND `prompt` opens with a work skill, else null. Never throws.
//   * `composeEmIntakeNotice(payload, body, deps)` — the ONE hook-response wiring: it appends that line
//     to a response's `notices` array (the same array the worker notices, the memory briefing and the
//     ride rows ride) for a `UserPromptSubmit` only, and returns the body unchanged otherwise.
// The wiring lives HERE rather than inline in lib/api/ingress.js because that file already sits under
// the 1500-line `file-size-lint` ceiling and may not grow a second function; the hook surface it plugs
// into is unchanged, and ingress.js's wire is one call (see its `composeEmIntakeNotice` call site).
//
// THE ROLE READ is lib/program/membership.js#programContextFor — the same one lib/program/em-lane-work.js
// asks — so "is this session a program EM" has ONE answer on every path. The deps resolution below is
// that module's `_effectiveDeps`/`_contextFor`, copied rather than imported (its helpers are private, and
// a caller that injects a reader must reach it the same way on both paths).
//
// NEVER THROWS (the never-refuse pin): an unreadable membership read, a CTM whose
// program tables do not exist, a malformed payload or any fault in this module all answer "no line", so
// a session that is not a program EM — and every CTM without the program store — is byte-for-byte
// unaffected by this module existing.

const { programContextFor } = require('./membership');

/** The work skills, typed at the START of a prompt in either the `/` or the `$` form. */
const WORK_SKILL_RE = /^\s*[\/$](design-doc|ctm:delegate|delegate|tl-commit|box-gate)\b/;

/** The one line, verbatim. Never prefixed, suffixed or re-wrapped by a caller. */
const EM_INTAKE_LINE = 'Program EM: this is a work skill. Decide in one line before starting — "Lane: <slug>" (memda_program_lane_create, the request and this skill in the brief) or "Here: <reason>".';

/** The production db module, resolved lazily so requiring this file never boots the database. */
let _defaultDbModule = null;
function _defaultDeps() {
  if (!_defaultDbModule) _defaultDbModule = require('../../db');
  return { dbModule: _defaultDbModule };
}

// The same rule lib/program/em-lane-work.js#_effectiveDeps applies: a caller that NAMED a handle owns
// it — including an explicit `{ dbModule: null }`, which means "no program db here" — and a caller that
// named none (lib/api/ingress.js holds a dbModule and names it) reads through the process's own module.
function _effectiveDeps(deps) {
  if (deps && typeof deps === 'object' && ('db' in deps || 'dbModule' in deps)) return deps;
  return _defaultDeps();
}

/** The program context of the caller: the injected reader wins (tests), the real membership read otherwise. */
function _contextFor(id, deps) {
  if (deps && typeof deps.programContextFor === 'function') return deps.programContextFor(id, deps);
  return programContextFor(id, _effectiveDeps(deps));
}

/** The rule itself, SYNCHRONOUSLY: the line for ONE prompt, or null. The shared body of
 *  `emIntakeLine` below and the hook wiring under it, so the two cannot answer differently. */
function _lineFor(ctmSessionId, prompt, deps = {}) {
  const id = String(ctmSessionId == null ? '' : ctmSessionId).trim();
  if (!id) return null;
  if (typeof prompt !== 'string' || !WORK_SKILL_RE.test(prompt)) return null;
  const context = _contextFor(id, deps);
  if (!context || context.role !== 'em') return null;
  return EM_INTAKE_LINE;
}

/**
 * The line for ONE prompt, or null. Null for anything that is not a work skill, for a
 * session whose program role is not `em`, and for any fault at all.
 *
 * @param {string} ctmSessionId the session the prompt arrived in (the hook payload's `ctm_id`)
 * @param {string} prompt the prompt text (the hook payload's own bounded head)
 * @param {{db?:object, dbModule?:object, programContextFor?:Function}} [deps]
 * @returns {Promise<string|null>}
 */
async function emIntakeLine(ctmSessionId, prompt, deps = {}) {
  try {
    return _lineFor(ctmSessionId, prompt, deps);
  } catch {
    // expected: a membership read that throws is "not a program EM" — the line is simply absent, and
    // nothing about the caller's prompt, turn or response is changed by this notice
    return null;
  }
}

/** The response's `notices` plus one line: the same append the memory briefing and the ride rows use. */
function _withNotice(body, text) {
  const notices = body && Array.isArray(body.notices) ? body.notices.slice() : [];
  notices.push({ receipt_id: null, text });
  return { ...(body || {}), notices };
}

/**
 * The hook response's `notices` plus the line, or the response unchanged.
 *
 * SYNCHRONOUS — and BY IDENTITY, returning the very object it was handed — whenever there is no line to
 * add: a non-`UserPromptSubmit` event, a prompt that names no work skill, a payload carrying no prompt
 * text, a session that is not a program EM, or any fault. So every ordinary hook answer is byte-for-byte,
 * and as promptly, the one it was before this module existed. The one asynchronous case is a `body` that
 * is itself an in-flight promise (lib/api/ingress.js composes the memory notice that way), which is
 * awaited before the line is appended.
 *
 * @param {object} payload the hook request body (the ingress `payload`, `prompt_head` and all)
 * @param {object|Promise<object>} body the response composed so far
 * @param {{db?:object, dbModule?:object, programContextFor?:Function}} [deps]
 * @returns {object|Promise<object>}
 */
function composeEmIntakeNotice(payload, body, deps = {}) {
  try {
    if (!payload || typeof payload !== 'object' || payload.hook_event_name !== 'UserPromptSubmit') return body;
    const prompt = typeof payload.prompt_head === 'string' ? payload.prompt_head
      : (typeof payload.prompt === 'string' ? payload.prompt : '');
    if (!prompt || !WORK_SKILL_RE.test(prompt)) return body;
    const text = _lineFor(payload.ctm_id, prompt, deps);
    if (!text) return body;
    if (body && typeof body.then === 'function') return body.then((resolved) => _withNotice(resolved, text));
    return _withNotice(body, text);
  } catch {
    // expected: a fault in this module costs the notice, never the hook
    return body;
  }
}

/** Test-only: drop the cached production db module so no test leaks into the next. */
function _resetForTests() {
  _defaultDbModule = null;
}

module.exports = {
  WORK_SKILL_RE,
  EM_INTAKE_LINE,
  emIntakeLine,
  composeEmIntakeNotice,
  _resetForTests,
};
