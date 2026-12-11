'use strict';

// The CLI's HTTP front
// door for an owner-directed merge.
//
//   land merge --owner-directed --quote "<the owner's exact words>" [--branch <local-branch>] [--json]
//     -> POST http://127.0.0.1:$CTM_PORT/api/landing/owner-merge { session:$CTM_SESSION_ID, quote, branch? }
//
// The AUTHORITY is CTM's: this module only carries the owner's words to the route and maps the
// HTTP answer onto the exit codes — 0 merged · 1 refused (typed reason) · 3 conflict (files
// listed) · 4 CTM unreachable. It never decides whether the merge is allowed, and it never touches
// git or the database itself (`bin/land.js` has neither today and keeps neither).
//
// `bin/land.js`'s argv dispatch is owned elsewhere (it is wired to `cmdOwnerMergeFrontDoor` below);
// this file owns the request and the mapping only.

const { strFlag } = require('../env-flags');

// The loopback leg is CTM on THIS host — 127.0.0.1, never a hostname that could resolve
// elsewhere, and never the hub.
const LOOPBACK_HOST = '127.0.0.1';
// The route's own 503/502 legs are CTM faults, not refusals the CLI can act on, so they share exit 1
// with the typed refusals; the payload keeps the server's own typed error either way.
const REFUSAL_STATUSES = new Set([400, 403, 404, 409, 502, 503]);

function _payloadOf(status, body) {
  if (body && typeof body === 'object') return body;
  return { ok: false, error: { code: 'ctm_bad_response', message: `CTM answered HTTP ${status} with no JSON body` } };
}

/**
 * POST the owner's quote to CTM's owner-merge route and map the answer onto the exit
 * codes. `fetchImpl` is injectable so a test never opens a socket.
 *
 * @param {object} input
 * @param {string} input.quote the owner's exact words (the caller passes them through verbatim)
 * @param {string} [input.branch] another local branch, when the quote names it
 * @param {string|number} input.port the CTM port (`CTM_PORT`)
 * @param {string} input.session the calling CTM session id (`CTM_SESSION_ID`)
 * @param {Function} [input.fetchImpl] fetch implementation (defaults to global fetch)
 * @returns {Promise<{exitCode:0|1|3|4, payload:object}>}
 */
async function requestOwnerMerge({ quote, branch, port, session, fetchImpl } = {}) {
  const doFetch = fetchImpl || globalThis.fetch;
  const url = `http://${LOOPBACK_HOST}:${port}/api/landing/owner-merge`;
  const body = { session, quote };
  if (typeof branch === 'string' && branch) body.branch = branch;
  let response;
  try {
    response = await doFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (error) {
    // CTM unreachable is its own exit code — the caller may be talking to a CTM that is
    // restarting, and "unreachable" is not "refused".
    return {
      exitCode: 4,
      payload: { ok: false, error: { code: 'ctm_unreachable', message: (error && error.message) || String(error) } },
    };
  }
  let parsed = null;
  try {
    parsed = await response.json();
  } catch {
    // expected: a non-JSON body (a proxy page, an empty 502). The status below still carries the
    // answer; a body-less answer is never read as a merge.
    parsed = null;
  }
  const payload = _payloadOf(response.status, parsed);
  if (response.status === 200) return { exitCode: 0, payload };
  // The conflict leg: `error:'conflict'` plus the file list.
  if (response.status === 409 && payload && payload.error === 'conflict') return { exitCode: 3, payload };
  if (REFUSAL_STATUSES.has(response.status)) return { exitCode: 1, payload };
  return {
    exitCode: 4,
    payload: { ok: false, error: { code: 'ctm_bad_response', message: `CTM answered HTTP ${response.status}` } },
  };
}

/**
 * The agent-facing front door: the `land merge --owner-directed` dispatch body. Reads the
 * caller's identity from the environment the CTM session injects (`CTM_SESSION_ID`, `CTM_PORT`).
 * A caller with no session is refused rather than treated as a human at a terminal.
 *
 * Returns `{ exitCode, payload }`; the caller prints `payload` as JSON and exits with `exitCode`.
 * `opts.quote` / `opts.branch` are the parsed flag values; `opts.session` / `opts.port` override the
 * two environment reads (a test seam — production takes them from the session's own env).
 *
 * @returns {Promise<{exitCode:0|1|3|4, payload:object}>}
 */
async function cmdOwnerMergeFrontDoor(opts = {}) {
  // The caller's identity is the CTM session's, read through the one env-flags parser.
  const session = opts.session || strFlag('CTM_SESSION_ID').trim();
  if (!session) {
    return { exitCode: 1, payload: { ok: false, error: { code: 'session_required', message: 'not inside a CTM session: CTM_SESSION_ID is unset' } } };
  }
  const port = opts.port || strFlag('CTM_PORT');
  if (!port) {
    return { exitCode: 4, payload: { ok: false, error: { code: 'ctm_unreachable', message: 'CTM_PORT is unset' } } };
  }
  return requestOwnerMerge({
    quote: opts.quote,
    branch: opts.branch,
    port,
    session,
    fetchImpl: opts.fetchImpl,
  });
}

module.exports = { requestOwnerMerge, cmdOwnerMergeFrontDoor, LOOPBACK_HOST };
