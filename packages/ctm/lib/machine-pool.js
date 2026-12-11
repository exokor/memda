'use strict';

// The pool core. This is the ONLY module that reads or writes the pool secret.
//
// One shared pool secret per pool, shaped `ctmpool1_<poolId>.<secret>`, stored in
// getDataDir()/machine-pool.json (mode 0600, atomic write). It is deliberately NOT stored in the
// DB — every member also sends the token OUTBOUND, so it cannot be hash-at-rest, and DB backups
// exist. The poolId half is public (it names the pool in logs and errors); the secret half is the
// 32 random bytes that authenticate.
//
// LEAF module: it requires only node built-ins and ./data-dir. It must NOT require
// hosted-sync-worker / machine-registry / remote-machine-create — lib/** dependency-cycle lint is
// at ceiling 0, and lib/auth-context.js (which does the inbound verification) is on that cycle's
// critical path. Everything is injectable so the unit test never touches the real data dir or the
// real clock (clock-free rule).
//
// A MEMBERSHIP CHANGE is news the
// mesh must not wait 30 s to hear — with trust 'pool' the mesh's desired set moves whenever the
// member set moves, so a member added/removed has to reach hub-bridge-mesh.reconcile() at once. This
// module cannot call the mesh (LEAF: the edge would close a lib/** cycle, ceiling 0), so it exposes
// the ONE listener seam below and the server wires it at boot (server/init/13.js). Nothing calls it
// in a unit harness, and a listener that is absent is simply "nobody is listening".
//
// A rotation WAITS FOR ITS MEMBERS.
// The old design's flat ten minutes stranded a laptop that was asleep when the operator removed a machine: it
// woke up holding a secret nobody accepted and had to be re-paired by hand. The window is therefore
// governed by ACKNOWLEDGEMENT, not by a stopwatch: every member that was present at the rotation is a
// WAITER until it proves it holds the new secret (lib/auth-context.js calls noteAck() on every
// successful inbound check with the CURRENT secret), and the old secret keeps being accepted for the
// waiters until the last one has caught up — capped at ROTATION_MAX_WINDOW_MS so a pool can never
// drift forever. The waiting member is not passive either: GET /api/pool/rotation hands the
// current secret to a caller that still holds the previous one, so a member that missed the push
// converges on its own (pullRotation below). Flag CTM_POOL_EASY off restores the flat window exactly.

const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { getDataDir } = require('./data-dir');
// The one program flag. Read AT CALL TIME (boolFlag) so a test can flip it per case.
const { poolEasyEnabled } = require('./pool-easy-flag');
// The rotation window's arithmetic, in its own leaf module — see its header for why
// (the factory's own-line budget) and for the two windows (`ROTATION_GRACE_MS`, the flat ten minutes,
// and `ROTATION_MAX_WINDOW_MS`, the seven-day cap on the wait for members).
const rotation = require('./machine-pool-rotation');
const { ROTATION_GRACE_MS, ROTATION_MAX_WINDOW_MS } = rotation;
// The per-member record
// revision. The ARITHMETIC lives in that leaf module (this factory is at its own-line budget); here the
// pair `{ rev, digest }` only rides the pool state file beside the roster version, so a member's
// revision survives a restart and never fleet-syncs (the fleet-synced `settings` store is the
// wrong home for a per-machine fact). The one returned accessor is `selfRecordStore()`, whose
// `get()`/`set(entry)` are exactly the `revStore` lib/population-self-record.js `selfRecord()` takes;
// `set` persists best-effort (`_persistSoon`, the noteAck rule) because its caller is a synchronous
// record read, and `{ rev: 0, digest: '' }` is "never persisted" (the column default).
const selfRecordModule = require('./population-self-record');

const TOKEN_PREFIX = 'ctmpool1_';
// poolId = 12 lowercase base32 chars (RFC 4648 lowercase alphabet, 32 symbols = 5 bits each).
const POOL_ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const POOL_ID_LENGTH = 12;
// The exact shape POOL_ID_ALPHABET mints: 12 lowercase base32 chars.
const POOL_ID_RE = /^[a-z2-7]{12}$/;
const SECRET_BYTES = 32;

// The instance-id grammar, from its
// ONE source — the require-free leaf lib/instance-id-shape.js. (Importing lib/machine-successor.js
// instead would close a lib/** cycle: that module requires THIS one back.) No member keys are known on
// this path, so the shape check is called WITHOUT `memberKeys`, exactly as the re-spelled copy was.
const { isInstanceIdShape: _isInstanceIdShape, toB64url: _toB64url } = require('./instance-id-shape');

function _poolFile() {
  return path.join(getDataDir(), 'machine-pool.json');
}

/** Constant-time compare over equal-length buffers; a length mismatch (or an empty side) is false. */
function _constantTimeEqual(a, b) {
  const left = Buffer.from(String(a == null ? '' : a), 'utf8');
  const right = Buffer.from(String(b == null ? '' : b), 'utf8');
  if (!left.length || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/** 12 lowercase base32 chars from `randomBytes` — the public pool id. */
function _mintPoolId(randomBytes) {
  const bytes = randomBytes(POOL_ID_LENGTH);
  let out = '';
  for (let i = 0; i < POOL_ID_LENGTH; i += 1) {
    out += POOL_ID_ALPHABET[bytes[i] % POOL_ID_ALPHABET.length];
  }
  return out;
}

/**
 * ctmpool1_<poolId>.<secret>; the secret is 32 random bytes, base64url.
 *
 * The public pool id and the secret are SEPARATE identities, so a rotation can keep the id and
 * mint only a fresh secret. `existingPoolId` is used verbatim when it is a well-formed id, and a
 * fresh one is minted otherwise — an id that is missing or malformed is never "preserved" into a
 * token shape nothing else accepts.
 */
function _mintToken(randomBytes, existingPoolId) {
  const poolId = typeof existingPoolId === 'string' && POOL_ID_RE.test(existingPoolId)
    ? existingPoolId
    : _mintPoolId(randomBytes);
  const secret = Buffer.from(randomBytes(SECRET_BYTES)).toString('base64url');
  return `${TOKEN_PREFIX}${poolId}.${secret}`;
}

/** The public half of a token, or '' when the shape is not a pool token. */
function poolIdOf(token) {
  const raw = String(token == null ? '' : token);
  if (!raw.startsWith(TOKEN_PREFIX)) return '';
  const rest = raw.slice(TOKEN_PREFIX.length);
  const dot = rest.indexOf('.');
  if (dot <= 0) return '';
  return rest.slice(0, dot);
}

/** Atomic write with mode 0600: temp file in the same dir, fsync, rename (the house pattern). */
async function _defaultWriteAtomic(file, data) {
  const dir = path.dirname(file);
  await fs.promises.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomUUID()}.tmp`);
  let handle = null;
  try {
    try {
      handle = await fs.promises.open(tmp, 'w', 0o600);
      await handle.writeFile(String(data), 'utf8');
      await handle.sync();
    } finally {
      if (handle) await handle.close();
    }
    await fs.promises.rename(tmp, file);
  } catch (error) {
    // REPORT-not-SWALLOW: a failed write must never leave a mode-0600 file holding the live pool
    // secret behind (no file but machine-pool.json may hold a code or the pool token). The
    // unlink is best-effort: `open()` may itself have failed, in which case there is no temp file.
    await fs.promises.unlink(tmp).catch(() => { /* expected: open() may have failed before the temp file existed */ });
    throw error;
  }
}

function _defaultReadFile(file) {
  return fs.promises.readFile(file, 'utf8');
}

// The third file op of the pool file, injectable for the same reason the other two are —
// `leave()` must not be untestable just because the path it unlinks is resolved from the process data
// dir, and a test must never be tempted to point `leave()` at a real pool file.
function _defaultUnlinkFile(file) {
  return fs.promises.unlink(file);
}

/**
 * @param {{now?: () => number, readFile?: (p: string) => Promise<string>, writeFileAtomic?: (p: string, d: string) => Promise<void>, unlinkFile?: (p: string) => Promise<void>, randomBytes?: (n: number) => Buffer}} [deps]
 */
function createMachinePool(deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const readFile = typeof deps.readFile === 'function' ? deps.readFile : _defaultReadFile;
  const writeFileAtomic = typeof deps.writeFileAtomic === 'function' ? deps.writeFileAtomic : _defaultWriteAtomic;
  const unlinkFile = typeof deps.unlinkFile === 'function' ? deps.unlinkFile : _defaultUnlinkFile;
  const randomBytes = typeof deps.randomBytes === 'function' ? deps.randomBytes : (n) => crypto.randomBytes(n);
  // Injectable so the unit test proves BOTH worlds without touching process.env; the
  // module default is the flag itself (`poolEasyEnabled()`, default ON).
  const easy = typeof deps.poolEasyEnabled === 'function' ? deps.poolEasyEnabled : poolEasyEnabled;

  // { version, token, previous: {token, until} | null, roster: {revision, updatedAt, by},
  //   members: string[], secretGeneration: number, previousValidUntil: number,
  //   ackedGeneration: {[instanceId]: number}, selfRecord: {rev, digest} }
  //
  // Fields, ADDED beside the earlier ones (never renamed): `secretGeneration` counts rotations,
  // `previousValidUntil` is the rotation window's end in ms epoch (0 = none) and `ackedGeneration`
  // records, per member present at the last rotation, the generation it last proved it holds. An
  // older build reads the same file and ignores the three extra keys (forward compatibility).
  let state = null;

  function _snapshot() {
    return state
      ? {
        version: 1,
        token: state.token,
        previous: state.previous ? { token: state.previous.token, until: state.previous.until } : null,
        roster: { ...state.roster },
        members: [...state.members],
        secretGeneration: rotation.generationOf(state.secretGeneration),
        previousValidUntil: rotation.windowEnd(state),
        ackedGeneration: rotation.normalizeAcks(state.ackedGeneration),
        selfRecord: selfRecordModule.normalizeRevEntry(state.selfRecord),
      }
      : null;
  }

  async function _persist() {
    await writeFileAtomic(_poolFile(), JSON.stringify(_snapshot(), null, 2));
  }

  /** Persist an ack WITHOUT blocking or failing the request that produced it — noteAck runs on lib/auth-context.js's synchronous auth path, the ack is already in memory, and the next successful request re-sends it. */
  function _persistSoon() {
    try {
      const pending = _persist();
      if (pending && typeof pending.catch === 'function') {
        pending.catch(() => {
          // expected: a failed ack write costs an extra ack round-trip at most; it must never surface
          // as a failed request on the path that recorded it (see the comment above).
        });
      }
    } catch {
      // expected: writeFileAtomic is async, but an injected fake may throw synchronously — same rule.
    }
  }

  /**
   * Rebuild `state` from its current value with `patch` applied. The three rotation fields ride
   * along, so a roster push, a membership write or a version bump can never silently drop them.
   */
  function _patchState(patch) {
    const base = state || {};
    const previous = base.previous || null;
    const next = {
      version: 1,
      token: String(base.token || ''),
      previous,
      previousValidUntil: previous ? Number(base.previousValidUntil) || Number(previous.until) || 0 : 0,
      secretGeneration: rotation.generationOf(base.secretGeneration),
      ackedGeneration: rotation.normalizeAcks(base.ackedGeneration),
      roster: rotation.normalizeRoster(base.roster),
      members: rotation.normalizeMembers(base.members),
      selfRecord: selfRecordModule.normalizeRevEntry(base.selfRecord),
      ...patch,
    };
    if (!next.previous) next.previousValidUntil = 0;
    state = next;
    return state;
  }

  /** Boot read. ENOENT (or any unreadable file) means "this machine has no pool" — never throws. Fires the pool-state notify on EVERY exit — see the note above `_notePoolChanged`. */
  async function load() {
    let raw = '';
    try {
      raw = await readFile(_poolFile());
    } catch {
      state = null; // expected: no pool file yet — a pool-less member is the normal first state
      _notePoolChanged();
      return;
    }
    try {
      const parsed = JSON.parse(String(raw || ''));
      const token = String((parsed && parsed.token) || '');
      if (!token.startsWith(TOKEN_PREFIX)) {
        state = null;
        _notePoolChanged();
        return;
      }
      const previous = parsed && parsed.previous && typeof parsed.previous === 'object'
        ? { token: String(parsed.previous.token || ''), until: Number(parsed.previous.until) || 0 }
        : null;
      // The three rotation fields are read with a default, so an older file (written before this
      // revision, or by an older build that ran here) loads as generation 0 with no ack bookkeeping —
      // and `previousValidUntil` falls back to the earlier `previous.until`, which is the same window.
      state = {
        version: 1,
        token,
        previous: previous && previous.token ? previous : null,
        previousValidUntil: Number(parsed && parsed.previousValidUntil) || 0,
        secretGeneration: rotation.generationOf(parsed && parsed.secretGeneration),
        ackedGeneration: rotation.normalizeAcks(parsed && parsed.ackedGeneration),
        roster: rotation.normalizeRoster(parsed && parsed.roster),
        members: rotation.normalizeMembers(parsed && parsed.members),
        selfRecord: selfRecordModule.normalizeRevEntry(parsed && parsed.selfRecord),
      };
    } catch {
      state = null; // expected: a garbled file is treated as "no pool", never a boot failure
    }
    _notePoolChanged();
  }

  function hasPool() {
    return !!(state && state.token);
  }

  function poolId() {
    return state ? poolIdOf(state.token) : '';
  }

  function token() {
    return state ? state.token : '';
  }

  // The secret lifecycle (verify / ensurePool / adopt / rotate / acceptRotation / pullRotation) lives
  // in `createSecretOps` at module scope so this factory stays inside its function-size budget
  // (tools/function-size-lint.js); it is handed this factory's state accessors, write path and crypto.
  const secret = createSecretOps({
    getState: () => state, setState: (next) => { state = next; },
    patchState: _patchState, persist: _persist, notePoolChanged: _notePoolChanged,
    mintToken: _mintToken, poolIdOf, constantTimeEqual: _constantTimeEqual, rotation,
    tokenPrefix: TOKEN_PREFIX, now, easy, randomBytes,
  });

  /** The membership set as a fresh array. A caller about to LEAVE must read this BEFORE `leave()`, which drops the set with the file — it is the ONLY correct list of rows to delete. */
  function members() {
    return state ? [...state.members] : [];
  }

  /**
   * The end of the rotation grace window (ms epoch), or
   * 0 when no rotation is in flight. The token itself is never exposed by this accessor — only WHEN
   * the previous secret stops being accepted, which is what the status card shows.
   */
  function previousValidUntil() {
    return rotation.windowEnd(state);
  }

  /** How many rotations this machine has performed (0 = never). */
  function secretGeneration() {
    return rotation.generationOf(state && state.secretGeneration);
  }

  /** Ack from lib/auth-context.js: this member proved it holds the CURRENT secret (lib/machine-pool-rotation.js `ackState`); the last one closes the window early. Returns whether anything changed. The write is async + best-effort (`_persistSoon`): this runs on the synchronous auth path. */
  function noteAck(instanceId) {
    const next = rotation.ackState(state, { instanceId, easy: easy() });
    if (!next) return false;
    state = next;
    _persistSoon();
    return true;
  }

  /** The rotation block lib/pool-status.js renders, and nothing more (never the token) — lib/machine-pool-rotation.js `rotationState`. */
  function rotationState() {
    return rotation.rotationState(state, { now: now() });
  }

  /** Is `id` a machine of this pool (and therefore dialled with the pool secret)? */
  function isMember(id) {
    const wanted = String(id == null ? '' : id).trim();
    if (!wanted || !state) return false;
    return state.members.includes(wanted);
  }

  /** Receive side: the pushed membership IS this member's set (self already excluded). */
  async function setMembers(ids) {
    _patchState({ members: rotation.normalizeMembers(ids) });
    if (state.token) await _persist();
    // Every membership write funnels through here — addMember, removeMember, the roster
    // push's receive side and the sweep's pull — so this ONE notify is what makes a member added or
    // removed reach the mesh immediately instead of on its next 30 s tick.
    _noteMembershipChanged();
    // The same write is pool-state news too — a member set that arrives with the pool (the
    // join's `adopt` + this write) has no other way to reach the LAN pairing window. A later fix closed the
    // residuals: `ensurePool()`, `adopt()` and a full pool DROP (`leave()`) now notify as well,
    // so every pool-state transition reaches the window on its own edge and none of them depends on
    // the window's 15 s backstop tick any more.
    _notePoolChanged();
    return members();
  }

  async function addMember(id) {
    const wanted = String(id == null ? '' : id).trim();
    if (!wanted) return members();
    return setMembers([...members(), wanted]);
  }

  async function removeMember(id) {
    const unwanted = String(id == null ? '' : id).trim();
    if (!unwanted) return members();
    return setMembers(members().filter((member) => member !== unwanted));
  }

  /**
   * Re-key ONE member id —
   * `fromId` -> `toId` — through the SAME `setMembers()` write every other membership change funnels
   * through, so the mesh notify and the pool-state notify fire exactly as for a plain add/remove. A
   * `fromId` that is not a member (or a blank/identical pair) changes nothing and returns the current
   * set, so the caller can re-key unconditionally off a row rename.
   */
  async function renameMember(fromId, toId) {
    const from = String(fromId == null ? '' : fromId).trim();
    const to = String(toId == null ? '' : toId).trim();
    if (!from || !to || from === to) return members();
    // Never re-key a member TO an id that is not instance-id shaped (in particular a key id —
    // a false successor). Refusal writes nothing. THROW convention: this leaf module has no
    // result object to carry the code, and its one caller (machine-successor.rekeyMachineRow) already
    // returned `{ok:false, code:'successor_id_malformed'}` before reaching here, so the throw is the
    // defense-in-depth boundary and never fires on that path.
    if (!_isInstanceIdShape(to)) {
      const error = new Error('successor id is not a valid instance id');
      error.code = 'successor_id_malformed';
      throw error;
    }
    const current = members();
    if (!current.includes(from)) return current;
    return setMembers(current.map((member) => (member === from ? to : member)));
  }

  /**
   * The RENAME's encoding-tolerant
   * sibling. Same write as `renameMember` (through `setMembers`), but each `fromIds` entry is matched
   * against a member NORMALISED through `toB64url`, so a key id stored in the pool file in STANDARD
   * base64 is found by the base64url spelling the `machines` row holds (and vice versa) — a
   * row id can be stored base64url while the pool member keeps standard base64.
   * `setMembers` de-duplicates, so `toId` appears EXACTLY once even when it was already a member (or
   * when two `fromIds` entries match). A `fromIds` none of which is a member changes nothing, exactly as
   * `renameMember` leaves an unknown `fromId` alone. `toId` keeps the instance-id guard.
   *
   * @param {string|string[]} fromIds one id, or several, in any base64 spelling
   * @param {string} toId a well-formed instance id
   */
  async function replaceMember(fromIds, toId) {
    const to = String(toId == null ? '' : toId).trim();
    if (!to) return members();
    // Never re-key a member TO an id that is not instance-id shaped (in particular a key id).
    // Same THROW convention as `renameMember` above — this leaf module carries no result object.
    if (!_isInstanceIdShape(to)) {
      const error = new Error('successor id is not a valid instance id');
      error.code = 'successor_id_malformed';
      throw error;
    }
    const wanted = new Set(
      (Array.isArray(fromIds) ? fromIds : [fromIds])
        .map((id) => _toB64url(String(id == null ? '' : id).trim()))
        .filter(Boolean),
    );
    if (wanted.size === 0) return members();
    const current = members();
    if (!current.some((member) => wanted.has(_toB64url(member)))) return current;
    return setMembers(current.map((member) => (wanted.has(_toB64url(member)) ? to : member)));
  }

  function rosterVersion() {
    return rotation.normalizeRoster(state && state.roster);
  }

  /**
   * Receive side (beyond the literal list of keys, which has no store-the-pushed-version call): the
   * receiver stores the version it just applied verbatim, so its next GET/pull answers with the set
   * the sender pushed instead of re-bumping and re-propagating. Returns the stored version.
   */
  async function setRosterVersion(version) {
    _patchState({ roster: rotation.normalizeRoster(version) });
    if (state.token) await _persist();
    return rosterVersion();
  }

  /** Revision+1, updatedAt = now(), by = self. A pool-less member starts at revision 1. */
  async function bumpRoster(selfId) {
    const current = rotation.normalizeRoster(state && state.roster);
    _patchState({ roster: { revision: current.revision + 1, updatedAt: now(), by: String(selfId || '') } });
    if (state.token) await _persist();
    return rosterVersion();
  }

  /**
   * Ordering: revision first, then updatedAt, then `by` as a string compare. `isNewer(a, b)`
   * answers "does a outrank b" — an equal triple is not newer.
   */
  function isNewer(a, b) {
    const left = rotation.normalizeRoster(a);
    const right = rotation.normalizeRoster(b);
    if (left.revision !== right.revision) return left.revision > right.revision;
    if (left.updatedAt !== right.updatedAt) return left.updatedAt > right.updatedAt;
    return left.by > right.by;
  }

  /**
   * Leave deletes the file — the token AND the membership set go with it, so a
   * re-joined box never dials a stale pool with a secret it no longer holds.
   *
   * The caller deletes the rows of `members()` — read BEFORE this call, because this
   * is what drops them — and NOTHING else. `deleteAllMachineRows()` is wrong here: it also deletes
   * rows the pool never owned (legacy env-token rows), which is how the live hub lost its two working
   * boxes.
   */
  async function leave() {
    state = null;
    // The pool DROP is what `hasPool()` reads, and it has already happened in memory
    // — so the notify goes out HERE, before the (possibly failing) unlink. A machine that has just
    // left its pool must stop serving its LAN listener at once; waiting for the window's backstop tick
    // would leave a PORT open on a machine with no pool and no code for up to 15 s, which is the
    // wrong direction for a security-relevant boundary to be slow in.
    _notePoolChanged();
    try {
      await unlinkFile(_poolFile());
    } catch (error) {
      // expected: no file to delete (a pool-less member leaving) is not a failure
      if (error && error.code !== 'ENOENT') throw error;
    }
  }

  return {
    load,
    hasPool,
    poolId,
    token,
    verify: secret.verify,
    isCurrent: secret.isCurrent,
    isPrevious: secret.isPrevious,
    noteAck,
    secretGeneration,
    rotationState,
    ensurePool: secret.ensurePool,
    adopt: secret.adopt,
    rotate: secret.rotate,
    acceptRotation: secret.acceptRotation,
    pullRotation: secret.pullRotation,
    rosterVersion,
    setRosterVersion,
    bumpRoster,
    selfRecordStore: () => ({ get: () => selfRecordModule.normalizeRevEntry(state && state.selfRecord), set: (entry) => { _patchState({ selfRecord: selfRecordModule.normalizeRevEntry(entry) }); if (state.token) _persistSoon(); } }),
    isNewer,
    members,
    previousValidUntil,
    isMember,
    setMembers,
    addPoolListener, // The instance spelling of the same multi-subscriber notify (one module-level registry)
    addMember,
    removeMember,
    renameMember, // re-key a member id through the same setMembers() write
    replaceMember, // re-key member id(s) matched in EITHER base64 spelling, deduping toId
    leave,
  };
}

// The process singleton lib/auth-context.js verifies against. auth-context's branch is
// SYNCHRONOUS (no I/O on the auth path), so it reads this instance's in-memory state; server.js
// awaits load() once at boot (before routes are served) to populate it.
let _singleton = null;

function getMachinePool() {
  if (!_singleton) _singleton = createMachinePool();
  return _singleton;
}

// The one membership-change listener, module-level on purpose — it covers the process
// SINGLETON above (whose instances the server builds with no deps: `getMachinePool()` is called with
// no arguments from a dozen places, so per-instance deps could not be wired reliably). `null` (the
// default, and what a harness sees) means nobody is listening.
let _membershipListener = null;

/**
 * Register (or clear, with a non-function) the ONE membership-change listener. The server passes
 * `() => hubBridgeMesh.reconcile()` at boot (server/init/13.js); a test passes a recorder.
 * @param {null|(() => unknown)} fn
 */
function setMembershipChangedListener(fn) {
  _membershipListener = typeof fn === 'function' ? fn : null;
}

/**
 * Best-effort notify after a membership write has landed in memory (and on disk). It must never fail
 * the write it reports: a listener fault is swallowed, and a returned promise (the mesh's reconcile
 * is async) is left to settle on its own — the change is already persisted, and the 30 s tick is the
 * backstop.
 */
function _noteMembershipChanged() {
  if (!_membershipListener) return;
  try {
    const pending = _membershipListener();
    if (pending && typeof pending.then === 'function') {
      pending.catch(() => {
        // expected: the listener owns its own failures (the mesh logs them); the membership write above
        // has already committed and must not be reported as failed because a reconcile did.
      });
    }
  } catch {
    // expected: as above — a notify is not a step of the membership write
  }
}

// The pool-state subscription — a
// SECOND notify, deliberately separate from the ONE-slot membership listener above. The membership
// listener's single slot is already given to the hub-bridge mesh at boot (server/init/13.js), so the
// LAN pairing window could not use it without clobbering the mesh; this one is a `Set` of any number
// of subscribers. Module-level for the same reason as `_membershipListener`: the server builds the
// process singleton with no deps (`getMachinePool()`), so a per-instance registry could not be
// reached from a dozen call sites.
const _poolListeners = new Set();

/**
 * Register a pool-state listener; returns an unsubscribe function. A non-function is ignored (unlike
 * `setMembershipChangedListener`, it never CLEARS the others — the two APIs have different jobs).
 * @param {Function} fn
 * @returns {() => void} unsubscribe
 */
function addPoolListener(fn) {
  if (typeof fn !== 'function') return () => {};
  _poolListeners.add(fn);
  return () => { _poolListeners.delete(fn); };
}

/**
 * Best-effort notify that the pool state was (re)read or changed. Same disposition as
 * `_noteMembershipChanged`: one subscriber throwing must not fail the others, nor the load or write it
 * reports, and a returned promise is left to settle on its own (the load has already committed and
 * must not be reported as failed because a subscriber's reconcile did).
 */
function _notePoolChanged() {
  if (_poolListeners.size === 0) return;
  for (const listener of [..._poolListeners]) {
    try {
      const pending = listener();
      if (pending && typeof pending.then === 'function') {
        pending.catch(() => {
          // expected: the subscriber owns its own failures (the window logs them); the load/write above
          // has already committed and must not be reported as failed because a reconcile did.
        });
      }
    } catch {
      // expected: as above — a notify is not a step of the load or the membership write
    }
  }
}

// The secret lifecycle of `createMachinePool` — verify / ensurePool / adopt / rotate / acceptRotation /
// pullRotation — hoisted to module scope (doc comments and all) so the factory stays inside its
// function-size budget (tools/function-size-lint.js), exactly as ./machine-pool-rotation.js holds the pure
// arithmetic. It owns only the state/IO glue; the factory injects its accessors (`getState`/`setState`),
// its write path (`patchState`/`persist`) and its crypto/clock hooks. Behaviour is byte-for-byte the
// inline block it replaces.
function createSecretOps({
  getState,
  setState,
  patchState,
  persist,
  notePoolChanged,
  mintToken,
  poolIdOf,
  constantTimeEqual,
  rotation,
  tokenPrefix,
  now,
  easy,
  randomBytes,
}) {
  /** Inbound check: synchronous over in-memory state, constant time on equal-length buffers. The previous-secret window is lib/machine-pool-rotation.js `verifyPrevious`. */
  function verify(bearer) {
    const raw = String(bearer == null ? '' : bearer);
    const state = getState();
    if (!raw.startsWith(tokenPrefix) || !state || !state.token) return false;
    if (constantTimeEqual(raw, state.token)) return true;
    // The previous secret's window — see lib/machine-pool-rotation.js `verifyPrevious`.
    if (!rotation.verifyPrevious(state, { now: now(), easy: easy() })) return false;
    return constantTimeEqual(raw, state.previous.token);
  }

  /**
   * The CURRENT secret only, never the grace one. A machine removed from the pool still holds
   * the previous secret for ROTATION_GRACE_MS, so a pool MUTATION (roster push, rotate) accepted on
   * the grace secret would let it rotate a remaining member to a token of its own choosing. The
   * legitimate remover dials with the secret that is still the receiver's current one, so it passes.
   */
  function isCurrent(bearer) {
    const raw = String(bearer == null ? '' : bearer);
    const state = getState();
    if (!raw.startsWith(tokenPrefix) || !state || !state.token) return false;
    return constantTimeEqual(raw, state.token);
  }

  /** "this is the secret you kept for me" — the PREVIOUS secret inside its TIME window: lib/machine-pool-rotation.js `previousInWindow`. */
  function isPrevious(bearer) {
    const raw = String(bearer == null ? '' : bearer);
    const state = getState();
    if (!raw.startsWith(tokenPrefix) || !state || !state.token || !state.previous) return false;
    // The TIME window only — see lib/machine-pool-rotation.js `previousInWindow`.
    if (!rotation.previousInWindow(state, { now: now() })) return false;
    return constantTimeEqual(raw, state.previous.token);
  }

  /** The first pairing on a pool-less member mints the pool (id + secret) at that moment. */
  async function ensurePool() {
    const current = getState();
    if (current && current.token) return current.token;
    patchState({ token: mintToken(randomBytes), previous: null });
    await persist();
    // A machine that just GAINED a pool holds a credential, so the LAN pairing window's
    // `hasPool()` predicate has flipped true and the port has to come up NOW — not on its backstop
    // tick, which is up to 15 s of a machine showing a code it cannot advertise a LAN url for.
    notePoolChanged();
    return getState().token;
  }

  /**
   * Join: the box stores the token the redeeming member handed it, plus the roster version and
   * the membership set — without it this box would send the pool secret to every target,
   * including the legacy env-token boxes that never joined and would 401 it.
   */
  async function adopt({ token: adoptedToken, roster, members } = {}) {
    const next = String(adoptedToken || '');
    if (!next.startsWith(tokenPrefix)) throw new TypeError('machine-pool: adopt requires a ctmpool1_ token');
    patchState({ token: next, previous: null, roster: rotation.normalizeRoster(roster), members: rotation.normalizeMembers(members) });
    await persist();
    // The join's other half — the adopted credential must reach the LAN pairing window
    // immediately, exactly as `ensurePool()` above and `setMembers()` below do.
    notePoolChanged();
  }

  /**
   * Mint a NEW SECRET and keep the old one accepted inbound for the window
   * of the members present at this rotation (lib/machine-pool-rotation.js `rotateState`). The PUBLIC
   * pool id is PRESERVED: an owner-pinned population assignment is bound to the pool id, so rotating
   * the secret — which also happens on every member removal — must not silently move every member to a
   * "new" pool. A pool-less member still mints a fresh id (there is nothing to preserve).
   */
  async function rotate() {
    const next = mintToken(randomBytes, poolIdOf(getState() && getState().token));
    setState(rotation.rotateState(getState(), { token: next, now: now(), easy: easy() }));
    await persist();
    return next;
  }

  /** Receiver side: the pushed token becomes current, the old one gets the flat grace — lib/machine-pool-rotation.js `acceptState`. */
  async function acceptRotation({ token: rotated, generation } = {}) {
    const next = String(rotated || '');
    if (!next.startsWith(tokenPrefix)) throw new TypeError('machine-pool: acceptRotation requires a ctmpool1_ token');
    const old = getState() && getState().token;
    if (old === next) return;
    setState(rotation.acceptState(getState(), { token: next, now: now(), generation }));
    await persist();
  }

  /** Pull side: adopt the secret a member's `GET /api/pool/rotation` handed back as CURRENT — lib/machine-pool-rotation.js `pullState`. */
  async function pullRotation({ token: pulled, generation } = {}) {
    const next = String(pulled || '');
    if (!next.startsWith(tokenPrefix)) throw new TypeError('machine-pool: pullRotation requires a ctmpool1_ token');
    const state = getState();
    const generationNext = Math.max(rotation.generationOf(generation), rotation.generationOf(state && state.secretGeneration) + 1);
    if (state && constantTimeEqual(state.token, next) && rotation.generationOf(state.secretGeneration) === generationNext) {
      return state.token; // already current — a second sweep in the same generation writes nothing
    }
    setState(rotation.pullState(state, { token: next, generation }));
    await persist();
    return getState().token;
  }

  return { verify, isCurrent, isPrevious, ensurePool, adopt, rotate, acceptRotation, pullRotation };
}

module.exports = {
  TOKEN_PREFIX,
  ROTATION_GRACE_MS,
  ROTATION_MAX_WINDOW_MS,
  createMachinePool,
  getMachinePool,
  poolIdOf,
  setMembershipChangedListener,
  addPoolListener,
};
