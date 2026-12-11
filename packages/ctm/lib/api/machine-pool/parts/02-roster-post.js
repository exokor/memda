// @a4-section 02-roster-post -- moved verbatim from 01-refuse-non.js (V lines 650-842) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
let S, _authenticatedSourceId, _instanceId, _pool, _refuseNonPeer, _refuseStaleSecret, _rosterCoordinatorId,
  _rosterCoordinatorIds, _send, rosterMembers;
srv.$mirrors({
  S: (v) => { S = v; }, _authenticatedSourceId: (v) => { _authenticatedSourceId = v; },
  _instanceId: (v) => { _instanceId = v; }, _pool: (v) => { _pool = v; },
  _refuseNonPeer: (v) => { _refuseNonPeer = v; }, _refuseStaleSecret: (v) => { _refuseStaleSecret = v; },
  _rosterCoordinatorId: (v) => { _rosterCoordinatorId = v; },
  _rosterCoordinatorIds: (v) => { _rosterCoordinatorIds = v; }, _send: (v) => { _send = v; },
  rosterMembers: (v) => { rosterMembers = v; },
});
// @a4-prelude-end

/**
 * This machine's OWN peer block for the roster — its live memberKey and its own relay
 * origins. Null when the flag is off or no key is available (a failed load is never fatal).
 *
 * The SAME `ownPeerAdvertisement`
 * the manifest uses, so the two channels can never drift; it adds the self-probe stamp
 * `relayVerified` and omits that key until a probe has landed.
 */
function selfPeerBlock() {
  if (!S.peerDirectEnabled()) return null;
  const memberKey = S.selfMemberKey();
  if (!memberKey) return null;
  return { memberKey, ...(S.selfEncFields() || {}), ...S.ownPeerAdvertisement() };
}

/**
 * Read this route's JSON body through the SHARED peer-control reader
 * (`lib/peer-identity.js`), which binds the bytes to a PROVEN principal's signed digest (401
 * `peer_digest_mismatch` on any difference) and leaves every other request to the fallback below — the
 * injected reader in a test, else a plain stream read. The binding lives in the shared module, not here.
 */
function _readJson(req) {
  return S.readPeerControlBody(req, (r) => {
    if (S._deps && typeof S._deps.readJsonRequestBody === 'function') return S._deps.readJsonRequestBody(r);
    return new Promise((resolve, reject) => {
      const chunks = [];
      r.on('data', (chunk) => chunks.push(chunk));
      r.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        if (!raw) return resolve({});
        try { resolve(JSON.parse(raw)); } catch { reject(new Error('invalid_json')); }
      });
      r.on('error', reject);
    });
  });
}

/** Map a body-read failure to this route's `_send` response (shared mapper). */
function _sendBodyReadFailure(res, error) {
  const failure = S.peerBodyReadFailure(error);
  return _send(res, failure.status, { ok: false, error: failure.error });
}

/**
 * Validate the ORIGINAL pushed roster `version` on its
 * RAW form, BEFORE the version gate and before ANY roster/version/row/pool mutation.
 *
 * WHY THIS EXISTS. `lib/machine-pool.js#_normalizeRoster` coerces every field with `Number(x) || 0`. A
 * body carrying `{"version":{"revision":1e999}}` therefore parses to `Infinity`, passes `isNewer()` and
 * reaches `setRosterVersion()`, whose `JSON.stringify` writes `Infinity` as `null`; the next read then
 * coerces that back to revision 0, silently RESETTING the roster version (so every later push looks
 * "newer" again). Nothing here is coerced, defaulted or repaired into an authority the sender did not
 * state: `revision` must be a plain safe integer >= 0, `updatedAt` (when present, for legacy
 * compatibility) the same, and `by` (when present) a bounded strict id. `by` is OPTIONAL and its EMPTY
 * form keeps the module's own documented normalization (`String(roster.by || '')`); nothing else is
 * invented for it.
 *
 * @returns {{present: boolean, ok: boolean,
 *            version: {revision: number, updatedAt?: number, by?: string}|null}}
 */
function _validateRosterVersion(raw) {
  if (raw === undefined) return { present: false, ok: true, version: null }; // absence is not a value
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { present: true, ok: false, version: null };
  const revision = raw.revision;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
    return { present: true, ok: false, version: null };
  }
  const version = { revision };
  if (raw.updatedAt !== undefined) {
    if (typeof raw.updatedAt !== 'number' || !Number.isSafeInteger(raw.updatedAt) || raw.updatedAt < 0) {
      return { present: true, ok: false, version: null };
    }
    version.updatedAt = raw.updatedAt;
  }
  if (raw.by !== undefined) {
    if (raw.by !== '' && !S.populationDirectory.isStrictId(raw.by)) return { present: true, ok: false, version: null };
    version.by = raw.by;
  }
  return { present: true, ok: true, version };
}

async function handleRosterGet(req, res) {
  if (_refuseNonPeer(req, res)) return;
  const pool = _pool();
  return _send(res, 200, {
    ok: true,
    poolId: pool.poolId(),
    version: pool.rosterVersion(),
    members: rosterMembers(),
    // The rotation generation, on the existing pull leg — a member that reads this and
    // sees a LATER generation than its own knows its secret has moved on and catches up through
    // GET /api/pool/rotation (lib/machine-registry-rotation.js `pullRotationIfBehind`). Additive: an older member
    // ignores it, and the window keeps accepting its secret either way.
    generation: typeof pool.secretGeneration === 'function' ? pool.secretGeneration() : 0,
  });
}

async function handleRosterPost(req, res) {
  if (_refuseNonPeer(req, res)) return;
  if (_refuseStaleSecret(req, res)) return;
  let body = null;
  try {
    body = await _readJson(req);
  } catch (error) {
    return _sendBodyReadFailure(res, error);
  }
  const pool = _pool();
  // `mode` is a CLOSED set — exactly the two literals below. A typo (`'DELTA'`,
  // `'delta '`), a null, or any non-string is REFUSED 400 HERE — before the version gate and before ANY
  // roster/version/row/pool mutation — instead of falling through to the legacy full-replace branch, which DELETES
  // every member the body does not list. An OMITTED mode stays the legacy full replace (explicit compatibility):
  // absence is not a malformed value and is never inferred to mean something new.
  const mode = (body && typeof body === 'object' && !Array.isArray(body)) ? body.mode : undefined;
  if (mode !== undefined && mode !== 'delta' && mode !== 'replace') {
    return _send(res, 400, { ok: false, error: 'roster_mode_invalid' });
  }
  // The ORIGINAL version is validated HERE — before the version gate and before any typed-field
  // read — so a poisoned (`Infinity`/`NaN`/fractional/negative/unsafe/non-numeric-string) or
  // non-object version can never reach `isNewer`/`setRosterVersion`. A TYPED mode (`delta`/`replace`)
  // is an explicit new-protocol push, so it must carry a version and a POSITIVE revision; an OMITTED
  // mode keeps the legacy compatibility rule below, where an ABSENT version is the old no-op.
  const checked = _validateRosterVersion((body && typeof body === 'object' && !Array.isArray(body)) ? body.version : undefined);
  const positiveRevision = checked.ok && checked.present && checked.version.revision >= 1;
  if (!checked.ok || (mode !== undefined && !positiveRevision)) {
    return _send(res, 400, { ok: false, error: 'roster_version_invalid' });
  }
  // Typed delta fields are validated BEFORE the owner-side write (and before the version gate, so a
  // malformed delta is a 400 at every revision rather than a silent `applied:false`).
  let deltaId = '';
  if (mode === 'delta') {
    const removed = Array.isArray(body.removed) ? body.removed : [];
    const upsert = Array.isArray(body.upsert) ? body.upsert : [];
    deltaId = removed.length === 1 ? removed[0] : null;
    if (typeof deltaId !== 'string' || !/^\S{1,160}$/.test(deltaId) || upsert.length) {
      return _send(res, 400, { ok: false, error: 'roster_delta_invalid' });
    }
  }
  // The VALIDATED object is what travels on — only fields this handler accepted, never the raw
  // (possibly extra-field) body value. An absent legacy version stays the documented empty shape.
  const version = checked.version || {};
  const current = pool.rosterVersion();
  if (!pool.isNewer(version, current)) {
    return _send(res, 200, { ok: true, applied: false, version: current });
  }
  // The CONSTANT one-id DELTA.
  // A removal is O(1) per recipient — the sender never attaches a whole roster to it — and it deletes
  // ONLY the member it names, only when that member is a POOL member HERE. A legacy env-token row (or
  // any row the delta does not name) is never touched, so a delta can never widen into a sweep.
  if (mode === 'delta') {
    const self = _instanceId();
    let deleted = 0;
    if (deltaId !== self && pool.isMember(deltaId)) {
      deleted = Number(await S._deps.db.deleteMachineRow(deltaId)) || 0;
      await pool.removeMember(deltaId);
    }
    await pool.setRosterVersion(version);
    if (S._deps.registry && typeof S._deps.registry.noteRegistryChanged === 'function') S._deps.registry.noteRegistryChanged();
    return _send(res, 200, { ok: true, applied: true, mode: 'delta', version: pool.rosterVersion(), deleted });
  }
  const self = _instanceId();
  const pushed = Array.isArray(body && body.members) ? body.members : [];
  // A full replace whose `members` is
  // EMPTY is refused BEFORE any write. A real roster always contains its sender (`rosterMembers` adds
  // self), so an empty one is a malformed/failed push, not "the pool is now empty" — trusting it used
  // to DELETE every previous member row (including the coordinator's off-LAN dial record). Version,
  // rows and pool members are left exactly as they were.
  if (!pushed.length) return _send(res, 400, { ok: false, error: 'roster_members_empty' });
  // Only PREVIOUS pool members may be deleted (a legacy env-token row is never one).
  const removable = typeof pool.members === 'function' ? pool.members() : [];
  // Pass the push's AUTHENTICATED source and this pool's coordinator, so a THIRD-PARTY pin in
  // the pushed roster is only written when the sender is the coordinator (the roster authority) or the
  // row's own instance. `_authenticatedSourceId` reads `req.ctmAuth.peerInstanceId` — the value the
  // auth wall (`lib/auth-context.js` `resolveAuth`) mints for the pool-secret/env bearer, never a
  // body/header/query actor. `_rosterCoordinatorIds` is this receiver's own assignment: EVERY canonical
  // coordinator id is protected from the delete loop, not just the primary `_rosterCoordinatorId`.
  const result = await S._deps.db.replaceRosterMachines({
    members: pushed,
    selfInstanceId: self,
    removable,
    sourceInstanceId: _authenticatedSourceId(req),
    coordinatorId: _rosterCoordinatorId(),
    protectIds: _rosterCoordinatorIds(),
  });
  await pool.setRosterVersion(version);
  // The pushed roster IS this member's membership set, less itself — that is what makes the
  // outbound bearer per target (a legacy env-token box is never in it and keeps getting the env one).
  await pool.setMembers(pushed
    .map((member) => String((member && member.instanceId) || ''))
    .filter((id) => id && id !== self));
  if (S._deps.registry && typeof S._deps.registry.noteRegistryChanged === 'function') S._deps.registry.noteRegistryChanged();
  return _send(res, 200, { ok: true, applied: true, version: pool.rosterVersion(), ...result });
}
// @a4-epilogue-begin
srv.$provide({
  get selfPeerBlock() { return selfPeerBlock; }, get _readJson() { return _readJson; },
  get _sendBodyReadFailure() { return _sendBodyReadFailure; },
  get _validateRosterVersion() { return _validateRosterVersion; },
  get handleRosterGet() { return handleRosterGet; }, get handleRosterPost() { return handleRosterPost; },
}, 'ffffff');
}; // @a4-epilogue-end
