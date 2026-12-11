'use strict';

// WHERE a lane runs — filter 5, the
// charter machines allow-list. `lib/program/placement.js` matches an allow-list entry against a
// machine's `id`, its pool `instanceId`, or its display `name`; the LOCAL candidate's `id` is `''`
// so a charter that names this box the way a human writes it —
// `"machines": ["", "box-a", "laptop-b"]` — can only match through these two fields.
//
// It lives here rather than in `lib/api/programs/parts/02-handle-post.js` because that part sits at
// its 1,500-line cap (`lint/file-size.config.json`); this module is the identity leaf.
//
// The readers are read AT CALL TIME, never captured at configure time: instance identity is primed by
// the boot path (`getCachedInstanceId()` answers `null` before `initDb`), and machine-self's
// `current()` is a live cache read. lib/** may not require server/**, so the production defaults are
// the lib-level singletons themselves — the same objects the server binds at `server/init/01.js` /
// `server/init/13.js` — never anything read off the server state object.
//
// A reader that is missing, or that answers nothing, leaves its field OFF the returned object: an
// empty `instanceId`/`name` would be indistinguishable from a real one, so none is ever invented.

/**
 * The local machine's placement identity, for `lib/program/placement.js` charter allow-list.
 * @param {{instanceIdentityAccess?:object, machineSelfStore?:object, hostname?:string}} [overrides]
 *   the readers. A caller (a unit test) injects them; production passes nothing and gets the lib
 *   singletons, resolved here at call time.
 * @returns {{instanceId?:string, name?:string}} only the fields a reader actually answered —
 *   `instanceId` from `getCachedInstanceId()` (`ctm-<host>-<port>`, `packages/shared/host-identity.js`), `name`
 *   from machine-self's `displayName` or, when that is blank, `os.hostname()` (the repo's hostname
 *   idiom, `lib/session-jobs.js`).
 */
function localMachineIdentity(overrides = {}) {
  const access = overrides.instanceIdentityAccess || require('../instance-identity-access');
  const store = overrides.machineSelfStore || require('../machine-self');
  const hostname = overrides.hostname !== undefined ? overrides.hostname : require('node:os').hostname();
  const instanceId = access && typeof access.getCachedInstanceId === 'function' ? access.getCachedInstanceId() : null;
  const displayName = store && typeof store.current === 'function' ? (store.current() || {}).displayName : null;
  const name = displayName || hostname;
  return { ...(instanceId ? { instanceId: String(instanceId) } : {}), ...(name ? { name: String(name) } : {}) };
}

module.exports = { localMachineIdentity };
