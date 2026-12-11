'use strict';

//
// The server-held read grant behind resolveReviewFile: a terminal link to a file that the
// resolver refuses because it sits outside the session's own worktree is still served when
// server can prove, from facts it already holds, that the file is inside a worktree the
// Review Hub admits, or the session's own stored conversation text named that path.
//
// Nothing here touches fs or sqlite: every read is injected through `deps`, so the whole
// short-circuit order is decidable in a pure unit test. The order is fixed:
//   the lexical deny runs FIRST, before any filesystem call: a sensitive expanded path
//        returns `sensitive-path` without a realpath/stat
//   canonical file (realpath; missing / directory / non-regular → not-found)
//   the deny list beats the grant on the canonical realpath too (the symlink case)
//   only link-detector extensions
//   admitted Review Hub worktree → root = that worktree
//   the session's stored text mentions the path → root = dirname(real)

const path = require('node:path');

// Any path SEGMENT equal to one of these refuses the grant. Every segment is checked,
// not just the basename — a listing/basename-only check is exactly the shape of the two
// shipped CVEs that motivated this check (Jupyter GHSA-v7vq-3x77-87vg, Vite CVE-2025-30208).
const SENSITIVE_SEGMENTS = Object.freeze(['.ssh', '.aws', '.gnupg', '.kube', '.docker', '.azure',
  '.gcloud', 'gcloud', 'Keychains', '.git', '.password-store', '.terraform.d']);
const SENSITIVE_BASENAME = /^(\.env(\..*)?|\.netrc|\.pgpass|\.npmrc|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|.*\.(pem|key|p12|pfx|kdbx)|credentials(\..*)?)$/i;

// A frozen mirror of CTMFileReference.EXTENSIONS (public/js/file-reference.js). A grant
// never serves a type the terminal would not have linked. Parity with the client list is
// enforced by a meta-test in tests-integration/file-reference-resolver.test.js — adding a
// type to the detector without adding it here fails the gate instead of reaching a user.
const GRANT_EXTENSIONS = Object.freeze((
  'md markdown mdown txt rst adoc html htm jsx js ts tsx mjs cjs json py rb go rs java cpp cc hpp cs php swift kt scala sh bash zsh yaml yml toml ini css scss less sql vue svelte lua dart'
).split(' '));

// The reason text is what the user reads (the preview error page and the
// Link-details dialog render it verbatim, so no client change is needed). It must name the
// cause and the way out, and must never leak resolver jargon ("authorized roots").
// The `not-found` row is the 404 wording the file-resolution client already renders for a
// missing file (public/js/file-resolution-client.js:167 'File not found').
const REFUSAL_REASONS = Object.freeze({
  'not-printed': "This file is outside this session's project and this session has not mentioned it, so CTM will not open it. Open it from a session whose project contains it.",
  'sensitive-path': 'CTM does not open credential or key files (.ssh, .aws, .env, *.pem …) from a link.',
  'unsupported-type': 'CTM opens documents and source files from links; this file type is not supported.',
  'not-found': 'File not found',
});

/** Refusal table: the stable code plus its exact user-facing sentence. */
function refusal(code) {
  return { code, reason: REFUSAL_REASONS[code] || '' };
}

// Boundary rule. The character before a match must not extend the path, and the
// character after must not continue it as a path, an identifier, or a file extension:
//   before ∉ [A-Za-z0-9_./~-] ... after ∉ [A-Za-z0-9_-], and not "." followed by [A-Za-z0-9]
// So a printed `/x/a.md` matches, but a printed `/x/a.md.bak` does not (the `.b` suffix),
// and phrases like "see /x/a.md:12", "(`/x/a.md`)", or "`/x/a.md`" do.
const TOKEN_BEFORE_RE = /[A-Za-z0-9_./~-]/;

function boundaryAt(text, index, length) {
  if (index > 0 && TOKEN_BEFORE_RE.test(text[index - 1])) return false;
  const next = text[index + length];
  if (next === undefined) return true;
  if (/[A-Za-z0-9_-]/.test(next)) return false;
  if (next === '.' && /[A-Za-z0-9]/.test(text[index + length + 1] || '')) return false;
  return true;
}

/** True when `text` contains `needle` at least once with a path boundary on both sides. */
function containsPathToken(text, needle) {
  const haystack = String(text == null ? '' : text);
  const value = String(needle == null ? '' : needle);
  if (!haystack || !value) return false;
  let index = haystack.indexOf(value);
  while (index >= 0) {
    if (boundaryAt(haystack, index, value.length)) return true;
    index = haystack.indexOf(value, index + 1);
  }
  return false;
}

const SENSITIVE_SEGMENT_SET = new Set(SENSITIVE_SEGMENTS);

/**
 * True when any segment of `realPath` is a credential/key directory, or its basename is
 * a credential/key file. Applied to the canonical realpath and to the lexical expanded path.
 */
function isSensitive(realPath) {
  const value = String(realPath == null ? '' : realPath);
  if (!value) return false;
  const segments = value.split(/[\\/]+/).filter(Boolean);
  if (!segments.length) return false;
  for (const segment of segments) {
    if (SENSITIVE_SEGMENT_SET.has(segment)) return true;
  }
  return SENSITIVE_BASENAME.test(segments[segments.length - 1]);
}

// Needle set: the raw requested string, the expandHome result, the canonical realpath,
// and the ~/… spelling of the realpath when it lives under $HOME. At most four entries, so
// the stored-text query never needs more than four instr() clauses.
function grantNeedles(requested, expanded, real, home) {
  const needles = [requested, expanded, real];
  if (home && real.startsWith(home + path.sep)) needles.push('~/' + real.slice(home.length + 1));
  return [...new Set(needles.filter(needle => typeof needle === 'string' && needle.length > 0))].slice(0, 4);
}

/**
 * @param {{requested:string, expanded:string, sessionId:string}} p
 * @param {object} deps
 * @param {(value:string)=>Promise<string>} deps.realpath        fs.promises.realpath
 * @param {(real:string)=>Promise<object>} deps.stat             fs.promises.stat (regular-file check)
 * @param {(real:string)=>string|null} deps.admittedRootFor      Review Hub registry, no I/O
 * @param {(sessionId:string, needles:string[])=>Promise<string[]>} deps.candidateTexts
 * @param {string} deps.home                                     realpath of $HOME ('' if unknown)
 * @returns {Promise<{ok:true, kind:'repo'|'printed', real:string, root:string}
 *                 | {ok:false, code:'not-found'|'sensitive-path'|'unsupported-type'|'not-printed'}>}
 */
async function grantForAbsolutePath(p, deps) {
  const requested = String(p?.requested || '');
  const expanded = String(p?.expanded || '');
  const sessionId = String(p?.sessionId || '');
  if (!expanded || !path.isAbsolute(expanded) || !sessionId) return { ok: false, code: 'not-printed' };

  // Deny beats grant — the lexical form the user typed, decided BEFORE any filesystem
  // call. A request for `~/.ssh/anything` is refused without a realpath/stat, so the server
  // never touches a credential path on behalf of a link (and a test can assert the deny on a
  // path that does not exist). The canonical form is re-checked after realpath below.
  if (isSensitive(expanded)) return { ok: false, code: 'sensitive-path' };

  // Decide on the canonical file, never on the request string.
  let real;
  try {
    real = await deps.realpath(path.resolve(expanded));
  } catch (error) {
    return { ok: false, code: 'not-found' }; // HANDLE: ENOENT/ELOOP/ENAMETOOLONG — no file, no grant
  }
  if (typeof real !== 'string' || !path.isAbsolute(real)) return { ok: false, code: 'not-found' };
  let stat;
  try {
    stat = await deps.stat(real);
  } catch (error) {
    return { ok: false, code: 'not-found' }; // HANDLE: vanished between realpath and stat
  }
  if (!stat || typeof stat.isFile !== 'function' || !stat.isFile()) return { ok: false, code: 'not-found' };

  // Deny beats grant — the canonical target (the lexical form was checked above, before
  // realpath, so a symlink whose target is a credential path is still refused here).
  if (isSensitive(real)) return { ok: false, code: 'sensitive-path' };

  // Only what the terminal could have linked.
  if (!GRANT_EXTENSIONS.includes(path.extname(real).slice(1).toLowerCase())) {
    return { ok: false, code: 'unsupported-type' };
  }

  // An admitted Review Hub worktree. In-memory, so it runs first.
  let admitted = null;
  try {
    admitted = deps.admittedRootFor(real) || null;
  } catch (error) {
    admitted = null; // HANDLE: a registry lookup failure degrades to the stored-text evidence path
  }
  if (admitted) return { ok: true, kind: 'repo', real, root: admitted };

  // The session's own stored text named this path (server-held evidence).
  const needles = grantNeedles(requested, expanded, real, deps.home);
  if (!needles.length) return { ok: false, code: 'not-printed' };
  let texts = [];
  try {
    texts = await deps.candidateTexts(sessionId, needles);
  } catch (error) {
    texts = []; // HANDLE: the stored-text path is evidence-only — a failed read is a miss (fail closed)
  }
  for (const text of Array.isArray(texts) ? texts : []) {
    for (const needle of needles) {
      if (containsPathToken(text, needle)) return { ok: true, kind: 'printed', real, root: path.dirname(real) };
    }
  }
  return { ok: false, code: 'not-printed' };
}

module.exports = {
  grantForAbsolutePath,
  containsPathToken,
  isSensitive,
  refusal,
  SENSITIVE_SEGMENTS,
  SENSITIVE_BASENAME,
  GRANT_EXTENSIONS,
};
