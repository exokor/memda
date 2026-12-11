'use strict';

const path = require('path');

// Observation only. A crashed CTM restart chain can tombstone the model-proxy lead tokens of
// live Claude sessions with NOTHING logging which code did it -- CTM's revokeLeadToken() logged
// nothing on success and the child's `DELETE /_admin/tokens` tombstoned silently. This module
// produces the two bounded one-line records the rule asks for, plus the call site they name.
//
// The site is derived from the stack at the ONE choke point (the supervisor's revokeLeadToken), not
// from per-call-site ids, so no caller is touched and the supervisor's frozen line ceiling is kept.
// It never prints more than the last 4 characters of a token -- never a whole token, fingerprint or
// settings path -- and it changes no revoke decision: both lines are written on the existing path.

// "No token value is printed, only its last 4 hex characters."
const TOKEN_SUFFIX_CHARS = 4;
const SESSION_PREFIX_CHARS = 8;
// Three frames name a chain (e.g. lifetime-exit -> adoption -> restore) without turning a log line
// into a payload; the bound is on the whole joined site.
const SITE_FRAME_LIMIT = 3;
const SITE_MAX_CHARS = 300;
// Frames that are plumbing, never a revoke site: the supervisor's own choke point (this line is
// written FROM it, so its frame is always the innermost caller) and this module.
const INTERNAL_FRAME_MARKERS = Object.freeze([
  'lib/oauth-proxy-supervisor.js',
  'lib/model-proxy/lead-revoke-log.js',
]);
// The project this site is reported relative to. A frame outside it keeps its path minus the
// absolute prefix rather than being dropped: an unexpected caller is exactly what this observation is hunting.
// The project root, from this module's OWN location (lib/model-proxy is two levels down). Never a
// directory name: the exported package has no `packages/ctm/` segment, so a name marker would
// leave every site absolute there (and the layout-literal lint forbids hard-coding that layout).
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const FRAME_LOCATION_RE = /^(.*):(\d+):(\d+)$/;

/** The last 4 characters of a token -- the ONLY part of it any line here may print. */
function _tokenSuffix(token) {
  return typeof token === 'string' ? token.slice(-TOKEN_SUFFIX_CHARS) : '';
}

/** The first 8 characters of a session id, or '-' when there is none to name. */
function _sessionPrefix(sessionId) {
  return (typeof sessionId === 'string' ? sessionId.slice(0, SESSION_PREFIX_CHARS) : '') || '-';
}

/** `generation or '-'`: a non-value must not render as "undefined"/"null" in a log line. */
function _generation(generation) {
  return generation === undefined || generation === null || generation === '' ? '-' : String(generation);
}

/**
 * The `<file>:<line>` a stack frame names. The column is always dropped, and a frame with no file
 * (V8's `native`, `eval`, or a bare `at async ...`) is skipped by returning null. An `eval` frame
 * (`at eval (eval at <anonymous> (/p/f.js:1:1), <anonymous>:1:1)`) nests parentheses, so a candidate
 * that still carries a bracket or whitespace after the outer wrapper is dropped too -- a mangled
 * "file" is worse than no frame, because a real site would be mis-reported.
 * @param {string} frame one line of V8's `Error.stack`
 * @returns {{file:string, line:string}|null}
 */
function _frameLocation(frame) {
  const text = String(frame).trim();
  if (!text.startsWith('at ')) return null;
  let locator = text.slice(3).trim();
  const open = locator.lastIndexOf('(');
  if (open !== -1 && locator.endsWith(')')) locator = locator.slice(open + 1, -1);
  if (/[()\s]/.test(locator)) return null;
  const match = FRAME_LOCATION_RE.exec(locator);
  if (!match || !match[1]) return null;
  return { file: match[1], line: match[2] };
}

/** Strip the absolute prefix, leaving a path relative to the project root. */
function _relativeFile(file) {
  const rel = path.relative(PROJECT_ROOT, file);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/');
  return file.replace(/^[/\\]+/, '');
}

/** True for a frame this module must never report as the site: node internals and its own plumbing. */
function _isInternalFrame(file) {
  if (file.startsWith('node:')) return true;
  return INTERNAL_FRAME_MARKERS.some((marker) => file.includes(marker));
}

/**
 * The first three non-internal frames of `stack`, as `<relative file>:<line>` joined with `<`,
 * or '-' when the stack holds none (e.g. a bare Error, or only supervisor/internal frames).
 * Bounded to 300 characters.
 * @param {string} [stack] defaults to the call site's own stack
 * @returns {string}
 */
function revokeCallSite(stack = new Error().stack) {
  const frames = [];
  for (const line of String(stack || '').split('\n')) {
    if (frames.length >= SITE_FRAME_LIMIT) break;
    const located = _frameLocation(line);
    if (!located || _isInternalFrame(located.file)) continue;
    frames.push(`${_relativeFile(located.file)}:${located.line}`);
  }
  const site = frames.join('<');
  return site ? site.slice(0, SITE_MAX_CHARS) : '-';
}

/**
 * The CTM-side line for one lead revoke, written on BOTH the reached and the
 * proxy-gone path of `revokeLeadToken`, so a revoke is never silent.
 * @param {{token?:string, sessionId?:string, generation?:number|string, site?:string}} [fields]
 * @returns {string} one newline-terminated line
 */
function leadRevokeLine({ token, sessionId, generation, site } = {}) {
  return `[lead-route] lead revoke session=${_sessionPrefix(sessionId)} gen=${_generation(generation)}`
    + ` tok=…${_tokenSuffix(token)} site=${site || '-'}\n`;
}

/**
 * The proxy child's line for one tombstone write, written once per token -- a second
 * `DELETE /_admin/tokens` of an already-revoked token writes nothing.
 * @param {{token?:string, sessionId?:string}} [fields]
 * @returns {string} one newline-terminated line
 */
function tombstoneLine({ token, sessionId } = {}) {
  return `[model-proxy] lead tombstoned session=${_sessionPrefix(sessionId)} tok=…${_tokenSuffix(token)}\n`;
}

/**
 * The single statement lib/oauth-proxy-supervisor.js's revokeLeadToken() calls: its file is at the
 * frozen line ceiling, so the write and the site derivation live here, and the site is read from
 * THIS stack -- the supervisor's own frame is skipped, which leaves the caller.
 * @param {string} token the token being revoked (only its last 4 characters are printed)
 * @param {{ctmSessionId?:string, processGeneration?:number}|undefined} entry the CTM-side registry entry
 */
function logLeadRevoke(token, entry) {
  const registration = entry && typeof entry === 'object' ? entry : {};
  process.stderr.write(leadRevokeLine({
    token,
    sessionId: registration.ctmSessionId,
    generation: registration.processGeneration,
    site: revokeCallSite(),
  }));
}

module.exports = {
  revokeCallSite,
  leadRevokeLine,
  tombstoneLine,
  logLeadRevoke,
};
