'use strict';

// The rotation-specific half of the
// machine registry sweep, split out of lib/machine-registry.js when the rotation catch-up took that file past
// the 1500-line cap (the same seam as lib/machine-registry-reach.js).
//
// WHY IT EXISTS AT ALL. A rotation waits for its members: the ROTATOR keeps accepting the previous
// secret for its whole window, so a member that was asleep does NOT get a 401 — it gets an ordinary
// answer carrying a rotation generation it has never seen. This is the member-side catch-up: given what
// the roster read told us, ask that member's `GET /api/pool/rotation` for the current secret and adopt it
// through the pool module (the ONE writer of the pool file), so the member converges with no re-pair.
//
// The factory takes the registry helpers it needs from lib/machine-registry.js (`getJsonBox` — the ONE
// timer site, which must stay in the registry's stabilization surface) instead of requiring that module
// back.

module.exports = function createRotationAccess(deps) {
  // Loud on purpose: a registry that forgets this would silently never converge after a rotation.
  if (!deps || typeof deps.getJsonBox !== 'function') {
    throw new Error('machine-registry-rotation: needs { getJsonBox } from lib/machine-registry.js');
  }
  const { getJsonBox, machinePoolOf, selfInstanceId, string, trimUrl, dispatchOwnerMutation, noteRegistryChanged } = deps;

  /**
   * A member's `/api/pool/roster` ANSWER, read into the shape the sweep needs.
   * `ok: false` / `version: null` is "nothing to adopt", never an error, but the HTTP STATUS is kept
   * because the caller needs it: a 401/403 is how a member says "your secret is not mine any more". The
   * additive `generation` is the signal that fires in the NORMAL case (see `pullRotationIfBehind`).
   */
  function readRosterAnswer(fetched) {
    if (!fetched || !fetched.ok) {
      return { ok: false, status: Number(fetched && fetched.status) || 0, version: null, members: null, generation: null };
    }
    const body = fetched.body;
    if (!body || typeof body !== 'object') return { ok: false, status: 200, version: null, members: null, generation: null };
    const version = body.version && typeof body.version === 'object' ? body.version : null;
    const generation = Number(body.generation);
    return {
      ok: !!version,
      status: 200,
      version,
      members: Array.isArray(body.members) ? body.members : [],
      generation: Number.isFinite(generation) && generation > 0 ? generation : 0,
    };
  }

  /**
   * The RETURNING member's catch-up — the other half of the rotation window. It has
   * TWO signals for the same fact:
   *
   *   - `status` — the member answered 401/403 to the secret we sent. The literal trigger, and the one
   *     that fires once a window has closed.
   *   - `generation` — the member we just read is on a LATER rotation than we are. This is the signal
   *     that actually fires in the normal case: the ROTATOR keeps accepting
   *     the previous secret for its whole window, so a sleeping member does NOT get a 401 from it — it
   *     gets a perfectly good answer carrying a generation it has never seen.
   *
   * Either way: ask that member's `GET /api/pool/rotation` with the (now previous) secret we hold, and
   * adopt what it returns through the pool module — the ONE writer of the pool file. Never throws, never
   * fails a sweep: an expired window or an older box simply means "no catch-up this tick".
   */
  async function pullRotationIfBehind(url, { pool, fetchImpl, timeoutMs, peerHeaders = {}, status = 0, generation = null } = {}) {
    if (!pool || typeof pool.hasPool !== 'function' || !pool.hasPool()) return null;
    if (typeof pool.pullRotation !== 'function') return null;
    const mine = typeof pool.secretGeneration === 'function' ? Number(pool.secretGeneration()) || 0 : 0;
    const refused = status === 401 || status === 403;
    const behind = Number.isFinite(Number(generation)) && Number(generation) > mine;
    if (!refused && !behind) return null;
    const answer = await getJsonBox(url, '/api/pool/rotation', { fetchImpl, timeoutMs, peerHeaders });
    if (!answer.ok) return null;
    const token = String((answer.body && answer.body.token) || '');
    if (!token) return null;
    try {
      await pool.pullRotation({ token, generation: (answer.body && answer.body.generation) });
    } catch {
      return null; // expected: an answer that is not a pool token is not adopted — never a sweep failure
    }
    return { generation: Number((answer.body && answer.body.generation)) || mine + 1 };
  }

  /** A member's roster answer from ITS `/api/pool/roster` — the parse is `readRosterAnswer` above. */
  async function readRoster(url, options = {}) {
    return readRosterAnswer(await getJsonBox(url, '/api/pool/roster', options));
  }

  /**
   * The ROSTER LEG of the sweep (moved here when the registry hit its 1500-line
   * cap; the same offset rule as the rest of this file). It is ONE read with TWO legs of DIFFERENT scope:
   *
   *   - ROTATION catch-up runs on EVERY sweep, production included, for a row the pool calls a MEMBER.
   *     That was the bug: the production sweep (lib/hosted-sync-worker.js) always passes `ambientTargetIds`,
   *     so a leg reached only from the omitted-selector diagnostic branch never ran where it was needed
   *     — a member that slept through a rotation never caught up and the hub's window never closed early.
   *     It stays cheap: `pullRotationIfBehind` dials `/api/pool/rotation` only when the answer's
   *     generation (or a 401/403) says we are behind, and the sweep's own 60 s stamp bounds the read.
   *   - ROSTER ADOPTION stays EXPLICIT-DEMAND ONLY (`adoptRoster`): a
   *     post-download comparison bounds nothing, so only the diagnostic call adopts. It adopts a
   *     strictly NEWER version (`pool.isNewer`); self is never written.
   */
  async function rosterLeg(machine, url, { deps = {}, adoptRoster = true, fetchImpl, timeoutMs, peerHeaders = {} } = {}) {
    const pool = machinePoolOf(deps);
    if (!pool || typeof pool.hasPool !== 'function' || !pool.hasPool()) return null;
    const member = typeof pool.isMember === 'function' && pool.isMember(machine.instanceId);
    if (!member && !adoptRoster) return null;
    const pulled = await readRoster(url, { fetchImpl, timeoutMs, peerHeaders });
    // The rotation question is answered BEFORE the roster question: the read above used a secret this
    // member may have moved past.
    const caughtUp = await pullRotationIfBehind(url, {
      pool, fetchImpl, timeoutMs, peerHeaders, status: pulled.status, generation: pulled.generation,
    });
    if (!adoptRoster || !pulled.ok || !pulled.version) return caughtUp ? { rotation: caughtUp } : null;
    if (typeof pool.isNewer !== 'function' || !pool.isNewer(pulled.version, pool.rosterVersion())) return null;

    const self = selfInstanceId(deps);
    // The roster row's
    // NAME and its `peer` block (which carries `relayOrigins`, lib/api/machine-pool.js `rosterMembers`)
    // ride into `replaceRosterMachines` — dropping them here is why an adopted row arrived nameless and
    // undialable off-LAN. The db write owns the filtering (loopback entries out, relay origins first).
    const members = pulled.members
      .map((row) => ({
        instanceId: string(row && (row.instanceId || row.instance_id), 160),
        displayName: string(row && (row.displayName || row.display_name), 200),
        ...(trimUrl(row && row.url) ? { url: trimUrl(row && row.url) } : {}),
        urls: (Array.isArray(row && row.urls) ? row.urls : []).map((u) => trimUrl(u)).filter(Boolean),
        ...(row && row.peer && typeof row.peer === 'object' ? { peer: row.peer } : {}),
      }))
      .filter((row) => row.instanceId && row.instanceId !== self);

    // Only PREVIOUS pool members may be deleted (a legacy env-token row is never one).
    const removable = typeof pool.members === 'function' ? pool.members() : [];
    await dispatchOwnerMutation(deps.db, 'replaceRosterMachines', [{ members, selfInstanceId: self, removable }], 'machine registry roster pull');
    if (typeof pool.setRosterVersion === 'function') await pool.setRosterVersion(pulled.version);
    if (typeof pool.setMembers === 'function') await pool.setMembers(members.map((row) => row.instanceId));
    noteRegistryChanged();
    return { version: pulled.version, members };
  }

  return { readRosterAnswer, readRoster, pullRotationIfBehind, rosterLeg };
};
