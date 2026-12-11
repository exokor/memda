'use strict';

// The LINT CLIENT for the real-life approvals path — the pure module tools/real-life-lint.js will
// call later. It is deliberately side-effect-free and prints NO value: a value only ever leaves
// this module as its fingerprint (`valueSha256Of`).
//
// THE ONE TRUST RULE. CTM mints approvals (packages/ctm/lib/real-life/approvals-route.js); this client
// may only READ and VERIFY them against CTM's own answer. It never decides an approval is valid on its
// own — `verifyEntry` returns 'ok' only when CTM's own GET agrees with the entry's key, and any failure
// (404 / mismatch / revoked / unreachable) is never 'ok'.
//
// `valueSha256Of` is re-exported from @memda/shared/real-life-approval-key, so CTM and this client hash a
// value with exactly ONE implementation.

const fs = require('node:fs');
const nodePath = require('node:path');
const { execFileSync } = require('node:child_process');
const { valueSha256Of } = require('@memda/shared/real-life-approval-key');

/** The approvals file, relative to a repo root. */
const APPROVALS_REL = 'lint/real-life-approvals.json';

/** The bearer env names the runtime API accepts, in the FIXED precedence CTM reads them with. */
const TOKEN_ENV_KEYS = Object.freeze(['CTM_TOKEN', 'MEMDA_CTM_TOKEN', 'CTM_API_TOKEN']);

/** The empty document shape (`{version:1, approvals:[]}`), freshly built so a caller cannot mutate a shared one. */
function emptyApprovals() {
  return { version: 1, approvals: [] };
}

function defaultGit(repoRoot) {
  return (args) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

/** Normalise an on-disk/at-ref document to `{version, approvals}`; anything unreadable is the empty document. */
function normaliseDocument(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return emptyApprovals(); // expected: a missing/corrupt approvals file reads as "no approvals yet"
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.approvals)) return emptyApprovals();
  return { version: Number(parsed.version) || 1, approvals: parsed.approvals };
}

/**
 * Read `lint/real-life-approvals.json` at the working tree, or at a git `ref`.
 * @param {string} repoRoot
 * @param {{ref?:string, git?:Function}} [options]
 * @returns {{version:number, approvals:Array<object>}}
 */
function loadApprovals(repoRoot, { ref, git } = {}) {
  if (ref) {
    const runGit = git || defaultGit(repoRoot);
    try {
      return normaliseDocument(runGit(['show', `${ref}:${APPROVALS_REL}`]));
    } catch {
      return emptyApprovals(); // expected: the ref predates the approvals file
    }
  }
  try {
    return normaliseDocument(fs.readFileSync(nodePath.join(repoRoot, APPROVALS_REL), 'utf8'));
  } catch {
    return emptyApprovals(); // expected: no approvals file yet
  }
}

/** The identity of one entry: its id when present, else its (path, family, valueSha256) key. */
function entryKey(entry) {
  const e = entry && typeof entry === 'object' ? entry : {};
  if (e.id) return String(e.id);
  return `${e.path || ''}|${e.family || ''}|${e.valueSha256 || ''}`;
}

/**
 * The entries present at the working tree that are ABSENT from the file at `base` (the merge base).
 * @param {string} repoRoot
 * @param {string} base a git ref
 * @param {{git?:Function}} [options]
 * @returns {Array<object>}
 */
function newEntriesSinceBase(repoRoot, base, options = {}) {
  const current = loadApprovals(repoRoot, options).approvals;
  const atBase = loadApprovals(repoRoot, { ...options, ref: base }).approvals;
  const baseKeys = new Set(atBase.map(entryKey));
  return current.filter((entry) => !baseKeys.has(entryKey(entry)));
}

/**
 * Ask CTM whether THIS entry is a live approval. Never decides on its own.
 * @param {{id?:string, path?:string, family?:string, valueSha256?:string}} entry
 * @param {{ctmUrl?:string, token?:string, fetch?:Function}} [options]
 * @returns {Promise<'ok'|'mismatch'|'revoked'|'not_found'|'unreachable'>}
 */
async function verifyEntry(entry, { ctmUrl, token, fetch: fetchImpl } = {}) {
  const e = entry && typeof entry === 'object' ? entry : {};
  const transport = defaultTransport();
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function' || !e.id) return 'unreachable';
  const base = String(ctmUrl || transport.ctmUrl).replace(/\/+$/, '');
  const bearer = token === undefined ? transport.token : token;
  let res;
  try {
    res = await doFetch(`${base}/api/real-life/approvals/${encodeURIComponent(String(e.id))}`, {
      method: 'GET',
      headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
    });
  } catch {
    return 'unreachable'; // expected: ECONNREFUSED / a thrown fetch is "could not check"
  }
  if (!res || typeof res.status !== 'number') return 'unreachable';
  if (res.status === 404) return 'not_found';
  if (res.status !== 200) return 'unreachable';
  let body;
  try {
    body = await res.json();
  } catch {
    return 'unreachable';
  }
  if (!body || typeof body !== 'object') return 'unreachable';
  if (body.revoked) return 'revoked';
  if (e.valueSha256 && String(body.value_sha256 || '') !== String(e.valueSha256)) return 'mismatch';
  if (e.path && String(body.path || '') !== String(e.path)) return 'mismatch';
  if (e.family && String(body.family || '') !== String(e.family)) return 'mismatch';
  return 'ok';
}

/**
 * Ask CTM to mint an approval for one value. Sends the fingerprint, never the value itself.
 * @param {{repoRoot:string, path:string, family:string, value:unknown, ownerWords?:string}} request
 * @param {{ctmUrl?:string, token?:string, fetch?:Function}} [options]
 * @returns {Promise<{status:number, body:object|null}>}
 */
async function requestApproval({ repoRoot, path: relPath, family, value, ownerWords }, { ctmUrl, token, fetch: fetchImpl } = {}) {
  const transport = defaultTransport();
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') return { status: 0, body: { error: 'unreachable', cause: 'no_fetch' } };
  const base = String(ctmUrl || transport.ctmUrl).replace(/\/+$/, '');
  const bearer = token === undefined ? transport.token : token;
  const payload = { repo_root: repoRoot, path: relPath, family, value_sha256: valueSha256Of(value) };
  if (ownerWords) payload.owner_words = ownerWords;
  try {
    const res = await doFetch(`${base}/api/real-life/approvals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
      body: JSON.stringify(payload),
    });
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null; // expected: a non-JSON error body still reports its status
    }
    return { status: res && typeof res.status === 'number' ? res.status : 0, body };
  } catch (error) {
    return { status: 0, body: { error: 'unreachable', cause: (error && error.code) || (error && error.name) || 'unknown' } };
  }
}

/**
 * The loopback transport the CTM hook uses: `http://localhost:${CTM_PORT}` and the bearer CTM exports
 * (CTM_TOKEN > MEMDA_CTM_TOKEN > CTM_API_TOKEN). Pure over its `env` argument.
 * @param {object} [env]
 * @returns {{ctmUrl:string, token:string}}
 */
function defaultTransport(env = process.env) {
  const port = String(env.CTM_PORT || env.PORT || '3456').trim() || '3456';
  let token = '';
  for (const key of TOKEN_ENV_KEYS) {
    if (env[key]) { token = String(env[key]).trim(); break; }
  }
  return { ctmUrl: `http://localhost:${port}`, token };
}

module.exports = {
  valueSha256Of,
  loadApprovals,
  newEntriesSinceBase,
  verifyEntry,
  requestApproval,
  transport: defaultTransport,
  APPROVALS_REL,
  TOKEN_ENV_KEYS,
  emptyApprovals,
  entryKey,
};
