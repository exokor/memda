'use strict';

// CTM mints (or re-uses) the
// chrome-door capability FILE for a Memda CODING turn and hands Memda the PATH only.
//
// "CTM mints, Memda mounts": the turn body gains `chrome_door: { token_path }` and nothing else
// crosses the wire — Memda builds the shim's command/argv itself, so a loopback caller can never
// choose what Memda spawns (path-only on the wire). The token's
// BYTES never appear here at all: `ensure()` returns `{ path }` and the file is 0600 under a 0700 dir
// (lib/chrome-door/tokens.js).
//
// Flag: `CTM_CHROME_DOOR`, read at CALL time through lib/env-flags.js, default ON in source.
// Off — or no session id to key the file on — is `null`, so the caller adds no body field and the
// turn body is byte-for-byte the earlier shape.

const { boolFlag } = require('../env-flags');
const { chromeTokenStore } = require('./tokens');

/**
 * The chrome-door body field for a Memda coding turn, or `null`.
 *
 * @param {string} sessionId the CTM session id (`session.id`) the capability file is keyed on.
 * @param {object} [deps] optional `{ dataDir, fs, randomBytes, tokenStore }` (tests inject a temp dir).
 * @returns {Promise<{ token_path: string }|null>}
 */
async function memdaTurnChromeDoor(sessionId, deps) {
  if (!boolFlag('CTM_CHROME_DOOR', true)) return null;
  const id = String(sessionId == null ? '' : sessionId);
  if (!id) return null;
  const { path } = await chromeTokenStore(deps).ensure(id);
  return { token_path: path };
}

module.exports = { memdaTurnChromeDoor };
