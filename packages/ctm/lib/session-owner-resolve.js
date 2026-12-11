'use strict';

// lib/session-owner-resolve.js — which CTM session OWNS an agent session key.
//
// Two readers resolve an agent session key (a transcript's session id) to its owning CTM session:
// the Memda import identity (api-prompts.js `_resolveMemdaImportIdentity`) and the transcript
// watcher's owner (server/parts/22-load-cursor.js `_resolveMemdaWatcherOwner`). Both try the key
// itself first and, when it carries a session-id prefix, the BARE id after it. The prefix test and
// the strip come from packages/shared/session-id.js, so a carried legacy-prefixed key resolves exactly like
// a current-prefixed one; in the tools layout (legacy === current) this is the old behaviour.
//
// Pure: the caller supplies the two lookups (each returns an owner id or '' and handles its own
// lookup errors), so this module never opens a database.

const sessionIds = require('@memda/shared/session-id.js');

/**
 * @param {string} key  the agent session key (e.g. `<prefix><uuid>`, or a bare id)
 * @param {{ ownerOfKey: (key: string) => string, ownerOfBareId: (bareId: string) => string,
 *           helpers?: { hasSessionIdPrefix: Function, stripSessionIdPrefix: Function } }} lookups
 * @returns {string} the owner id, or '' when neither lookup finds one
 */
function resolveOwnerBySessionKey(key, { ownerOfKey, ownerOfBareId, helpers = sessionIds } = {}) {
  const id = String(key || '').trim();
  if (!id) return '';
  const direct = String((typeof ownerOfKey === 'function' && ownerOfKey(id)) || '').trim();
  if (direct) return direct;
  if (!helpers.hasSessionIdPrefix(id)) return '';
  const bareId = helpers.stripSessionIdPrefix(id);
  if (!bareId) return '';
  return String((typeof ownerOfBareId === 'function' && ownerOfBareId(bareId)) || '').trim();
}

module.exports = { resolveOwnerBySessionKey };
