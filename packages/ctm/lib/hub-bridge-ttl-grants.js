'use strict';

// The TTL-grant STORE and
// its durable mirror, `<dataDir>/hub-bridge-ttl-grants.json`.
//
// Why this file exists: `lib/hub-bridge-access.js` owns the access DECISION (the trust policy, the
// asks, the deny latch) and used to hold the TTL grant maps too; this file gave those maps a durable
// mirror, and the store no longer fit inside that file's 1500-line ceiling (tools/file-size-lint.js).
// The TTL rows and everything that reads or writes their file therefore live here — the same cure
// `lib/hub-bridge-browser-access.js` already is for the browser half of the same store.
// The access module requires this one and re-exports every name below, so no caller of it changes.
//
// What it owns:
//
//   * the TTL rows themselves — `grants` (pairKey -> Map<tier, expiresAtMs>) and `mintedAt`
//     (`${pairKey}\u0000${tier}` -> the ms that row was minted, the `at`) — and their whole life
//     cycle: mint, sweep, revoke, list, snapshot;
//   * the file: `<dataDir>/hub-bridge-ttl-grants.json`, `{v:1, rows:[…]}`, mode 0600, written
//     tmp → fsync → rename on the SAME write chain as the trust file, hydrated ONCE per process
//     before the first TTL read or write, and rewritten by every deletion of TTL state;
//   * the store's two audit footprints: the `grants_restore` row a hydrate writes, and the
//     `grant_persist_failed` row a failed mint write writes. Both go through the caller's `audit`.
//
// What it deliberately does NOT own: the trust file (a TTL persist never touches it), the pending asks
// and the deny latch (never persisted — an ask is re-raised by the box's next call), and the
// decision itself (the tier vocabulary, `coversTier`), which stay in lib/hub-bridge-access.js and are
// handed in through the deps below.
//
// The store is a factory over that explicit interface, so a test can drive it with an injected clock
// and an injected host-boot instant and never reach the real data dir.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeFileAtomic } = require('@memda/shared/platform/fs-replace.js');

// The TTL grants' own file. SEPARATE from the trust file on purpose — a corrupt
// ephemeral file must never break a trust read, and a trust PUT must never carry TTL rows through.
const TTL_GRANTS_FILE = 'hub-bridge-ttl-grants.json';
// The two slacks. BOOT absorbs `os.uptime()` rounding when the host-boot instant is
// derived; FUTURE absorbs a small clock step against the future-dated guard.
const BOOT_SLACK_MS = 60_000;
const FUTURE_SLACK_MS = 60_000;
// The TTL clamp — one hour by default, never more than eight. Both moved here with the
// TTL rows (lib/hub-bridge-access.js re-exports them, so no caller of it changes).
const DEFAULT_TTL_SEC = 3600;
const MAX_TTL_SEC = 28800;

/** The clamp a requested TTL is coerced by — 1 s .. MAX_TTL_SEC, DEFAULT_TTL_SEC when absent. */
function clampTtlSec(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TTL_SEC;
  return Math.min(MAX_TTL_SEC, Math.max(1, Math.trunc(n)));
}

/** The scope a callerSessionId names — `allSessions` (`'*'`) is every session of the machine. */
function grantScope(callerSessionId, allSessions) {
  return callerSessionId === allSessions ? 'machine' : 'session';
}

/**
 * The wire/route shape of one grant row — the shape BOTH halves report (a durable trust-file row
 * and a TTL row), so it lives beside the TTL rows rather than in the decision file.
 * `allSessions` is the machine-scope sentinel the caller binds.
 */
function grantRow(allSessions, { machineId, callerSessionId, tier, always, ttlSec, expiresAt }) {
  return {
    machineId,
    callerSessionId,
    tier,
    scope: grantScope(callerSessionId, allSessions),
    always: always === true,
    ttlSec: always === true ? null : ttlSec,
    expiresAt: always === true ? null : expiresAt,
  };
}

/**
 * Copy the TTL-grant row's own audit fields — `kind`, the restore counts (`kept`/`dropped`)
 * and the mint write's `persisted` — onto an audit row. ADDITIVE: a row without them is byte-for-byte
 * what it was, which is why this is a copy rather than a shape. The rows it describes are this store's
 * (`grants_restore`, `grant_persist_failed`), so they are shaped here.
 * @returns {object} the same row, decorated
 */
function decorateAuditRow(row, entry = {}) {
  if (typeof entry.kind === 'string' && entry.kind) row.kind = entry.kind;
  if (entry.kept !== undefined) row.kept = Math.max(0, Number(entry.kept) || 0);
  if (entry.dropped !== undefined && entry.dropped && typeof entry.dropped === 'object') {
    row.dropped = {
      expired: Math.max(0, Number(entry.dropped.expired) || 0),
      preBoot: Math.max(0, Number(entry.dropped.preBoot) || 0),
      futureDated: Math.max(0, Number(entry.dropped.futureDated) || 0),
      invalid: Math.max(0, Number(entry.dropped.invalid) || 0),
    };
  }
  if (entry.persisted !== undefined) row.persisted = entry.persisted === true;
  // The gate-
  // refusal row's `pendingId` and the API mint/revoke rows' own fields — `surface`, `scope`, `ttlSec`,
  // `always`, `removed`. ADDITIVE, exactly like the fields above: a row that names none of them is
  // byte-for-byte what it was. `op`, `tier` and `code` are already on the base row (lib/hub-bridge-access.js
  // `audit()`), so a refusal row needs nothing more here than its `pendingId` and `kind`.
  if (entry.pendingId !== undefined && entry.pendingId !== null) row.pendingId = String(entry.pendingId);
  if (typeof entry.surface === 'string' && entry.surface) row.surface = entry.surface;
  if (typeof entry.scope === 'string' && entry.scope) row.scope = entry.scope;
  if (entry.ttlSec !== undefined) {
    row.ttlSec = entry.ttlSec === null ? null : Math.max(0, Number(entry.ttlSec) || 0);
  }
  if (entry.always !== undefined) row.always = entry.always === true;
  if (entry.removed !== undefined) row.removed = Math.max(0, Number(entry.removed) || 0);
  return row;
}

/**
 * The TTL-grant store.
 *
 * @param {object} deps
 * @param {() => string} deps.dataDir      the resolved data dir the file lives in
 * @param {() => number} deps.now          the injected clock (ms)
 * @param {() => (number|undefined)} deps.hostBootMs  the injected host-boot instant; absent or
 *                                         not finite reads the process uptime instead
 * @param {() => boolean} deps.configured  whether the caller is configured at all (an unconfigured
 *                                         store has no data dir of its own: nothing to hydrate)
 * @param {(row: object) => void} deps.audit          the caller's audit writer
 * @param {(run: Function) => Promise} deps.chainWrite  the shared trust write chain
 * @param {(machineId: string, callerSessionId: string) => string} deps.pairKey
 * @param {string} deps.allSessions        the `'*'` machine-scope sentinel
 * @param {(tier: string) => boolean} deps.isValidTier
 * @param {(grantTier: string, tier: string) => boolean} deps.coversTier
 * @param {(machineId: string, callerSessionId: string, tier: string) => boolean} deps.persistedGrant
 *                                         the durable (trust-file) grant lookup `tierLive` shares with
 *                                         `decide()`; absent = TTL rows only
 * @param {number} deps.maxTtlSec          the future-dated ceiling's clamp
 * @param {(value: string) => (string|null)} deps.normalizeOrigin  the door's origin normalizer
 * @param {{ rows: () => Array<object>, restore: (row: object) => boolean }} deps.doors  the browser
 *                                         half's live door rows and its restore hook (the `door`)
 * @returns {object} the store
 */
function createTtlGrantStore(deps) {
  // pairKey -> Map<tier, expiresAtMs>. TTL grants, kept in memory for the decision path and mirrored to
  // `hub-bridge-ttl-grants.json` so a CTM restart keeps them (only a host reboot or
  // an expiry revokes one).
  const grants = new Map();
  // `${pairKey}\u0000${tier}` -> the ms that TTL grant was minted. Kept beside
  // `grants` (whose value stays a bare expiry, so every reader of it is unchanged) because a persist
  // writes an `at` and a hydrate drops a row minted before the host booted.
  const mintedAt = new Map();
  // The TTL file is hydrated ONCE per process, lazily, before the first read/write
  // of TTL state (`hydrate()`). The flag is what makes "once" true; `reset({keepDisk:true})` clears it
  // so a test can simulate a process restart.
  let hydrated = false;
  // The test seam: the DEFAULT `reset()` starts a test from a clean data dir, so the next hydrate
  // must ignore whatever a previous test left in the file. A flag rather than a delete on purpose: this
  // module publishes no synchronous filesystem call (bin/main-thread-lint.js would have to ledger one,
  // and only the trust file's mtime-cached read is ledgered), and a teardown can then never race
  // another test's write.
  let diskStale = false;

  const nowMs = () => Number(deps.now()) || 0;

  /** The TTL grants' absolute path — `<dataDir>/hub-bridge-ttl-grants.json`. */
  function filePath() {
    return path.join(deps.dataDir(), TTL_GRANTS_FILE);
  }

  /** The host-boot instant (ms). Injected in tests; otherwise derived from the process uptime. */
  function hostBootMs() {
    const injected = Number(deps.hostBootMs());
    if (Number.isFinite(injected) && injected > 0) return injected;
    try {
      return Date.now() - os.uptime() * 1000;
    } catch {
      return 0; // expected: no uptime — nothing is "before boot", so nothing is dropped for that reason
    }
  }

  /**
   * One persisted TTL row, or null when it is not one. `door` is the chrome-door sub-object of a
   * `tier:'browser'` door grant; a generic browser row and every read/exec row have none.
   */
  function sanitizeRow(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const machineId = String(raw.machineId || '');
    const callerSessionId = String(raw.callerSessionId || '');
    const tier = String(raw.tier || '');
    if (!machineId || !callerSessionId) return null;
    if (!deps.isValidTier(tier) || tier === 'none') return null;
    const expiresAt = Number(raw.expiresAt);
    if (!Number.isFinite(expiresAt) || !(expiresAt > 0)) return null;
    const row = {
      machineId,
      callerSessionId,
      tier,
      expiresAt,
      at: Number.isFinite(Number(raw.at)) ? Number(raw.at) : 0,
    };
    if (raw.door !== undefined && raw.door !== null) {
      // A door sub-object is only meaningful on a browser row, and a malformed one invalidates the row
      // (better to drop it than to restore a half-read door grant).
      if (tier !== 'browser') return null;
      const door = raw.door && typeof raw.door === 'object' ? raw.door : null;
      if (!door) return null;
      const origins = [];
      for (const value of Array.isArray(door.origins) ? door.origins : []) {
        const origin = deps.normalizeOrigin(value);
        if (!origin) return null;
        if (!origins.includes(origin)) origins.push(origin);
      }
      if (door.mode !== undefined && door.mode !== null && door.mode !== '' && door.mode !== 'observe' && door.mode !== 'act') return null;
      row.door = {
        leadSessionId: door.leadSessionId === undefined || door.leadSessionId === null ? null : String(door.leadSessionId),
        origins,
        mode: door.mode === 'act' ? 'act' : 'observe',
        developer: door.developer === true,
      };
    }
    return row;
  }

  /**
   * Every LIVE TTL grant (read/exec/generic-browser from `grants`, door rows from the browser
   * store) as one flat array. Expired rows are skipped (at write), so a write PRUNES them from the
   * file too. `sharedPageIds`/`sharedGeneration` are deliberately NOT here.
   * @returns {Array<object>}
   */
  function snapshot(now) {
    const doors = new Map();
    for (const row of deps.doors.rows()) {
      doors.set(deps.pairKey(row.machineId, row.callerSessionId), row);
    }
    const rows = [];
    for (const [pairKey, byTier] of grants.entries()) {
      const [machineId, callerSessionId] = pairKey.split('\u0000');
      for (const [tier, expiresAt] of byTier.entries()) {
        if (!(Number(expiresAt) > now)) continue;
        const row = {
          machineId,
          callerSessionId,
          tier,
          expiresAt: Number(expiresAt),
          at: Number(mintedAt.get(`${pairKey}\u0000${tier}`)) || 0,
        };
        const door = tier === 'browser' ? doors.get(pairKey) : null;
        if (door) {
          row.door = {
            leadSessionId: door.leadSessionId === undefined || door.leadSessionId === null ? null : String(door.leadSessionId),
            origins: Array.isArray(door.origins) ? door.origins.slice() : [],
            mode: door.mode === 'act' ? 'act' : 'observe',
            developer: door.developer === true,
          };
        }
        rows.push(row);
      }
    }
    return rows;
  }

  /** Write `{v:1, rows}` atomically — sibling tmp, fsync, rename — mode 0600. */
  async function writeFile(payload) {
    const file = filePath();
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    // The platform seam's atomic replace — sibling tmp, fsync, rename (retried on win32),
    // then a directory fsync — so a crash can never leave the name pointing at a short or empty file.
    await writeFileAtomic(file, `${JSON.stringify(payload, null, 2)}\n`, { mode: deps.fileMode });
    return payload;
  }

  /**
   * Mirror the current TTL state to disk on the shared write chain (so concurrent mints
   * serialize). Never throws — a persist failure is reported so the mint can stay live and carry
   * `persisted:false`, and a caller that names the triple it was minting gets the REPORT audit row.
   * @param {{machineId:string, callerSessionId:string, tier:string}|null} [failed] the mint this write
   *        was for, when there was one
   * @returns {Promise<{ok:true}|{ok:false, error:Error}>}
   */
  async function persist(failed = null) {
    try {
      await deps.chainWrite(() => writeFile({ v: 1, rows: snapshot(nowMs()) }));
      return { ok: true };
    } catch (error) {
      if (failed) {
        deps.audit({
          kind: 'grant_persist_failed',
          machineId: failed.machineId,
          callerSessionId: failed.callerSessionId,
          tier: failed.tier,
          ok: false,
          reason: String((error && error.code) || (error && error.message) || 'persist_failed').slice(0, 120),
        });
      }
      return { ok: false, error };
    }
  }

  /**
   * Hydrate the store from its file ONCE, before the first read/write of TTL state. A row
   * is dropped when it is malformed, already expired, future-dated beyond the clamp, or
   * minted before the host booted. One audit row records the outcome.
   */
  function hydrate() {
    if (hydrated) return;
    // An unconfigured store (a bare unit test) has no data dir of its own: nothing to hydrate, and the
    // flag stays clear so a later configure() still gets its one hydrate.
    if (!deps.configured()) return;
    hydrated = true;
    // The test seam: a default reset() starts from a clean data dir, so this process's first hydrate
    // reads nothing. The flag is consumed here, so a later `{keepDisk:true}` reset still restarts.
    if (diskStale) {
      diskStale = false;
      return;
    }
    let text = null;
    try {
      text = fs.readFileSync(filePath(), 'utf8');
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        // Nothing was ever persisted — a normal first boot, not a fault. It still writes its ONE
        // row with `ok:true` and `reason:'absent'`, so an operator can tell "hydrate ran and found
        // nothing" from "hydrate never ran" (a missing TTL file previously wrote no row at all).
        deps.audit({ kind: 'grants_restore', ok: true, kept: 0, reason: 'absent', dropped: { expired: 0, preBoot: 0, futureDated: 0, invalid: 0 } });
        return;
      }
      deps.audit({ kind: 'grants_restore', ok: false, reason: 'unreadable' });
      return;
    }
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null; // REPORT via the ok:false row below: a half-written or hand-broken file restores nothing
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.rows)) {
      deps.audit({ kind: 'grants_restore', ok: false, reason: 'invalid' });
      return;
    }
    const now = nowMs();
    const bootMs = hostBootMs();
    const futureCeiling = now + deps.maxTtlSec * 1000 + FUTURE_SLACK_MS;
    const dropped = { expired: 0, preBoot: 0, futureDated: 0, invalid: 0 };
    let kept = 0;
    for (const raw of parsed.rows) {
      const row = sanitizeRow(raw);
      if (!row) {
        dropped.invalid += 1;
        continue;
      }
      if (!(row.expiresAt > now)) {
        dropped.expired += 1;
        continue;
      }
      if (row.expiresAt > futureCeiling) {
        dropped.futureDated += 1;
        continue;
      }
      if (row.at < bootMs - BOOT_SLACK_MS) {
        dropped.preBoot += 1;
        continue;
      }
      if (row.tier === 'browser' && row.door) {
        const ok = deps.doors.restore({
          machineId: row.machineId,
          callerSessionId: row.callerSessionId,
          leadSessionId: row.door.leadSessionId,
          origins: row.door.origins,
          mode: row.door.mode,
          developer: row.door.developer,
          expiresAt: row.expiresAt,
          at: row.at,
        });
        if (!ok) {
          dropped.invalid += 1;
          continue;
        }
      }
      mint({ pairKey: deps.pairKey(row.machineId, row.callerSessionId), tier: row.tier, expiresAt: row.expiresAt, atMs: row.at });
      kept += 1;
    }
    deps.audit({ kind: 'grants_restore', ok: true, kept, dropped });
  }

  /** Record one live TTL row (the in-memory half of a mint, or one accepted hydrate row). */
  function mint({ pairKey, tier, expiresAt, atMs }) {
    const byTier = grants.get(pairKey) || new Map();
    byTier.set(tier, expiresAt);
    grants.set(pairKey, byTier);
    // The row carries when it was minted, so a later hydrate can drop a pre-boot row.
    mintedAt.set(`${pairKey}\u0000${tier}`, Number(atMs) || 0);
  }

  /**
   * The live grant covering `tier` for this pair, or null. Expired rows are dropped as they are seen.
   * @returns {{tier:string, expiresAt:number}|null}
   */
  function active(pairKey, tier) {
    const byTier = grants.get(pairKey);
    if (!byTier) return null;
    const now = nowMs();
    // At read: a clock step forward must not honour a row the file's future-dated guard would have
    // dropped at hydrate.
    const futureCeiling = now + deps.maxTtlSec * 1000 + FUTURE_SLACK_MS;
    let found = null;
    for (const [grantTier, expiresAt] of [...byTier.entries()]) {
      if (!(Number(expiresAt) > now) || Number(expiresAt) > futureCeiling) {
        byTier.delete(grantTier);
        mintedAt.delete(`${pairKey}\u0000${grantTier}`);
        continue;
      }
      if (deps.coversTier(grantTier, tier)) found = { tier: grantTier, expiresAt };
    }
    if (!byTier.size) grants.delete(pairKey);
    return found;
  }

  /**
   * Is a read/exec tier grant
   * LIVE for this pair RIGHT NOW? This is THE ONE GRANT PREDICATE — `decide()` calls this same function
   * for its `via:'grant'` answer (lib/hub-bridge-access.js), and the Allow post-condition reads it back,
   * so the two can no longer drift. Four lookups, in this order: a live TTL row for (machine, session);
   * a live TTL row for (machine, `'*'`); `deps.persistedGrant(machine, session, tier)`; then
   * `deps.persistedGrant(machine, '*', tier)`. The durable rows come from the TRUST FILE (the source of
   * truth for `always:true` grants) and are NOT swept by the TTL expiry sweep — only the two TTL
   * rows are, and they are swept as they are read. It never reads a browser door row (whose
   * post-condition is the door's `browserGrantFor`). It hydrates first, so a caller that only ever
   * asks this question still sees the TTL grants a restart kept. Exported as `tierGrantLive` by
   * lib/hub-bridge-access.js.
   * @returns {boolean}
   */
  function tierLive(machineId, callerSessionId, tier) {
    const id = String(machineId || '');
    const session = String(callerSessionId || '');
    const wanted = String(tier || '');
    if (!id || !session || !deps.isValidTier(wanted) || wanted === 'none') return false;
    hydrate();
    if (active(deps.pairKey(id, session), wanted) || active(deps.pairKey(id, deps.allSessions), wanted)) return true;
    const persisted = typeof deps.persistedGrant === 'function' ? deps.persistedGrant : null;
    return Boolean(persisted && (persisted(id, session, wanted) || persisted(id, deps.allSessions, wanted)));
  }

  /**
   * Drop the TTL rows of one pair, `coversTier`-wise: no `wanted` drops every tier, and a `wanted`
   * drops that tier and every tier covering it (revoking `read` also drops `exec`, the way a grant is
   * honoured).
   * @returns {number} rows removed
   */
  function revoke(pairKey, wanted) {
    const byTier = grants.get(pairKey);
    if (!byTier) return 0;
    let removed = 0;
    for (const grantTier of [...byTier.keys()]) {
      if (!wanted || deps.coversTier(grantTier, wanted)) {
        byTier.delete(grantTier);
        mintedAt.delete(`${pairKey}\u0000${grantTier}`);
        removed += 1;
      }
    }
    if (!byTier.size) grants.delete(pairKey);
    return removed;
  }

  /** Drop exactly one tier of one pair (a derived worker's `browser` row). @returns {boolean} removed */
  function dropTier(pairKey, tier) {
    const byTier = grants.get(pairKey);
    if (!byTier || !byTier.delete(tier)) return false;
    mintedAt.delete(`${pairKey}\u0000${tier}`);
    if (!byTier.size) grants.delete(pairKey);
    return true;
  }

  /**
   * At read: every LIVE row, expired ones pruned on the way out, as the flat
   * `{machineId, callerSessionId, tier, expiresAt}` shape the display list is built from.
   * @returns {Array<{machineId:string, callerSessionId:string, tier:string, expiresAt:number}>}
   */
  function liveRows(now) {
    const rows = [];
    for (const [pairKey, byTier] of [...grants.entries()]) {
      for (const [tier, expiresAt] of [...byTier.entries()]) {
        if (!(Number(expiresAt) > now)) {
          byTier.delete(tier);
          mintedAt.delete(`${pairKey}\u0000${tier}`);
        }
      }
      if (!byTier.size) {
        grants.delete(pairKey);
        continue;
      }
      const [machineId, callerSessionId] = pairKey.split('\u0000');
      for (const [tier, expiresAt] of byTier.entries()) rows.push({ machineId, callerSessionId, tier, expiresAt });
    }
    return rows;
  }

  /**
   * Tests only. Clears the rows and the hydrate flag.
   *
   * The test seam: `{keepDisk: true}` is a PROCESS RESTART — the in-memory maps and the hydrate
   * flag go, the TTL file on disk stays, exactly as a `restart-ctm.sh` would leave them. The default
   * leaves the file alone too and marks it STALE, so the next hydrate ignores it: a test that does not
   * opt in starts from a clean dir without this module ever calling the filesystem.
   */
  function reset({ keepDisk = false } = {}) {
    grants.clear();
    mintedAt.clear();
    hydrated = false;
    diskStale = !keepDisk;
  }

  return {
    filePath,
    hostBootMs,
    sanitizeRow,
    snapshot,
    hydrate,
    persist,
    mint,
    active,
    tierLive,
    revoke,
    dropTier,
    liveRows,
    reset,
  };
}

module.exports = {
  TTL_GRANTS_FILE,
  BOOT_SLACK_MS,
  FUTURE_SLACK_MS,
  DEFAULT_TTL_SEC,
  MAX_TTL_SEC,
  clampTtlSec,
  grantScope,
  grantRow,
  decorateAuditRow,
  createTtlGrantStore,
};
