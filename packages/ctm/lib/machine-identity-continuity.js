'use strict';

// The durable MACHINE-ID
// CONTINUITY — the proven old→new mapping a re-minted pool member leaves behind, and the walk that
// turns "which id is this really?" into a single synchronous answer.
//
// WHY. A pool member that re-mints its CTM instance id (a data-dir move changed the host fingerprint)
// is the SAME MACHINE under a new id. lib/machine-successor.js already re-keys the pinned `machines`
// row, but it recorded nothing durable — a console line only — so every CURRENT-OWNER pointer that
// still named the dead id (a fleet responsibility, a population coordinator) kept naming it for ever.
// This module is the ONE place that records the proof (`machine_id_aliases`) and the ONE caller that
// re-keys those pointers (the store op `successorRekey`). It is NOT a transfer: the machine is the
// same, so no rehome, no Memda/brain call, no data movement, no owner ceremony.
//
// A LEAF. It requires only `./env-flags` (the flag reader) and `./instance-id-shape` (the instance-id grammar,
// itself require-free) and holds no database handle of its own: every write takes the owner surface
// (`{ hubRoleStoreMutate }`) as an argument and goes through the SAME closed action
// lib/storage/hub-role-store.js exposes — the serving thread still holds no SQL. Requiring this module
// back from lib/machine-successor.js (its caller) is safe: there is no cycle.
//
// THE MIRROR. `canonicalMachineId` is SYNCHRONOUS (the probe/manifest path cannot await), so it walks
// an in-memory mirror of the alias graph. The mirror is built on the FIRST write this process makes
// (`recordAlias` / `healSelfFromLineage`) and refreshed after every successful write, so a process
// that has recorded or healed nothing returns every id as its own canonical id — "no evidence, no
// alias", which is the honest answer, never a guessed one.

const flags = require('./env-flags');

// Bounded walk: an alias chain deeper than this is not a plausible re-mint history, and a cycle must
// never spin. Eight hops is the brief's own bound.
const MAX_ALIAS_HOPS = 8;

// The CLOSED proof set, mirroring the machine_id_aliases CHECK constraint.
const ALIAS_PROOFS = Object.freeze(['probe', 'receive', 'self', 'owner']);

// The instance-id grammar, from its
// ONE source — the require-free leaf lib/instance-id-shape.js. (Importing lib/machine-successor.js
// instead would close a lib/** cycle: that module requires THIS one back.) No member keys are known on
// this path, so the shape check is called WITHOUT `memberKeys`, exactly as the re-spelled copy was.
const { isInstanceIdShape: _isInstanceIdShape } = require('./instance-id-shape');

// The in-memory mirror: priorId -> {successorId, provenAt}. `null` until the first write this process
// performs. Never exported; a caller reads it only through canonicalMachineId / aliasesOf.
let _mirror = null;
// The owner surface the last write used, kept so a later synchronous answer can be refreshed without a
// second wiring site. Set (never cleared) by recordAlias / healSelfFromLineage.
let _db = null;

function continuityError(code, message, status) {
  const error = new Error(message);
  error.name = 'MachineIdentityContinuityError';
  error.code = code;
  error.status = status || 500;
  return error;
}

function _id(value) {
  return String(value == null ? '' : value).trim();
}

function _storeOf(db) {
  if (!db || typeof db.hubRoleStoreMutate !== 'function') {
    throw continuityError('role_unavailable', 'the hub-role owner store is not available', 503);
  }
  return db;
}

/**
 * The successor-pointer rekey gate (`CTM_SUCCESSOR_POINTER_REKEY`, default ON in source). The accessor is read
 * DEFENSIVELY: this module ships before lib/env-flags.js gains `successorPointerRekeyEnabled` (the
 * flag file is owned by another worker), so an absent accessor means the ON default — a re-mint must
 * never silently stop re-keying because a flag was not registered in the same change.
 */
function _rekeyEnabled() {
  try {
    return typeof flags.successorPointerRekeyEnabled === 'function'
      ? flags.successorPointerRekeyEnabled() !== false
      : true;
  } catch {
    return true; // expected: a flag-registry fault must not block the durable alias write — the ON default stands
  }
}

function _report(line, error) {
  try {
    console.error(`${line}: ${(error && error.message) || error}`);
  } catch {
    // expected: a logging fault never fails an identity write
  }
}

function _buildMirror(rows) {
  const mirror = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const prior = _id(row && row.priorId);
    const successorId = _id(row && row.successorId);
    if (!prior || !successorId || prior === successorId) continue;
    mirror.set(prior, { successorId, provenAt: Number(row.provenAt) || 0 });
  }
  return mirror;
}

// Apply ONE edge immediately, so a mirror-refresh failure can never lose the write this process just
// made. A DIFFERENT successor overwrites (the store does the same); the same successor keeps the
// newest provenAt. The ID-FLAP rule mirrors the store op: recording P->S proves S is CURRENT, so any
// edge that named S as its PRIOR id is dropped — keeps the mirror a functional graph (no 2-cycle) and
// canonicalMachineId frame-independent.
function _applyAliasToMirror(priorId, successorId, provenAt) {
  if (!_mirror) _mirror = new Map();
  _mirror.delete(successorId);
  const existing = _mirror.get(priorId);
  if (!existing || existing.successorId !== successorId || provenAt >= existing.provenAt) {
    _mirror.set(priorId, { successorId, provenAt });
  }
}

// Best-effort full rebuild from the durable rows, so rows written by ANOTHER process appear too. A
// fault leaves the delta this process already applied in place.
async function _syncMirror(db) {
  try {
    const result = await db.hubRoleStoreMutate('aliasList', {});
    _mirror = _buildMirror(result && result.aliases);
  } catch (error) {
    _report('machine-identity-continuity: alias mirror refresh failed', error);
  }
}

/**
 * The newest edge in the graph (`provenAt` desc, then prior id) — the deterministic winner a CYCLE
 * resolves to. A cycle names no terminal id, so the answer must not depend on where the walk started.
 */
function _newestEdgeSuccessor() {
  const mirror = _mirror || new Map();
  let bestPrior = '';
  let best = null;
  for (const [priorId, edge] of mirror) {
    if (!best || edge.provenAt > best.provenAt || (edge.provenAt === best.provenAt && priorId > bestPrior)) {
      best = edge;
      bestPrior = priorId;
    }
  }
  return best ? best.successorId : '';
}

/**
 * The canonical id of `id`: follow the proven edges at most MAX_ALIAS_HOPS times. A terminal id (no
 * successor) is its own canonical id; an unknown id is its own canonical id; a CYCLE resolves to the
 * successor of the NEWEST edge in the mirror (deterministic, start-independent); exhausting the hop
 * budget returns the id reached, never an unbounded walk.
 */
function canonicalMachineId(id) {
  const start = _id(id);
  if (!start) return start;
  const mirror = _mirror || new Map();
  if (mirror.size === 0) return start;
  let current = start;
  const seen = new Set();
  for (let hop = 0; hop < MAX_ALIAS_HOPS; hop += 1) {
    if (seen.has(current)) return _newestEdgeSuccessor() || start;
    seen.add(current);
    const edge = mirror.get(current);
    if (!edge) return current;
    current = edge.successorId;
  }
  return current;
}

/** Every id that canonicalizes to `canonicalMachineId(id)`, including `id` itself. Sorted, distinct. */
function aliasesOf(id) {
  const start = _id(id);
  const canonical = canonicalMachineId(start);
  const all = new Set([start, canonical]);
  const mirror = _mirror || new Map();
  for (const [priorId, edge] of mirror) {
    all.add(priorId);
    all.add(edge.successorId);
  }
  const out = [];
  for (const candidate of all) {
    if (candidate && canonicalMachineId(candidate) === canonical) out.push(candidate);
  }
  return [...new Set(out)].sort();
}

/**
 * Record the PROVEN `priorId -> successorId` link durably, then (unless `CTM_SUCCESSOR_POINTER_REKEY`
 * is off) re-key every current-owner pointer that still names `priorId`. Idempotent: the store treats
 * the same successor as a replay and a different successor as the newer proof, and `successorRekey`
 * reports an empty change on a second call.
 *
 * @param {{priorId:string, successorId:string, proof?:string, at?:number, db:object}} args
 *   `db` is the owner surface (`{ hubRoleStoreMutate }`) — required, and never stored globally as a
 *   hidden dependency of a caller that did not name it.
 * @returns {Promise<{ok:true, alias:object|null, replayed:boolean, rekey:object|null}>}
 */
async function recordAlias(args = {}) {
  const priorId = _id(args.priorId);
  const successorId = _id(args.successorId);
  if (!priorId || !successorId || priorId === successorId) {
    throw continuityError('alias_invalid', 'priorId and successorId must be non-empty and differ', 400);
  }
  // Never record an alias edge TO an id that is not instance-id shaped — in particular a key id
  // (never mint a `receive` edge to an Ed25519 SPKI key id). Refused HERE, before
  // the durable write — the last continuity-layer backstop before lib/storage/hub-role-store.js's own,
  // and the refusal code main landed is `alias_invalid`. Refusal writes nothing.
  if (!_isInstanceIdShape(successorId)) {
    throw continuityError('alias_invalid', 'successorId must be a well-formed instance id', 400);
  }
  const proof = args.proof === undefined || args.proof === null ? 'probe' : String(args.proof);
  if (!ALIAS_PROOFS.includes(proof)) {
    throw continuityError('alias_invalid', `proof must be one of ${ALIAS_PROOFS.join(', ')}`, 400);
  }
  const db = _storeOf(args.db);
  _db = db;
  const at = Number.isFinite(Number(args.at)) ? Math.trunc(Number(args.at)) : Date.now();

  const result = await db.hubRoleStoreMutate('aliasRecord', { priorId, successorId, proof, at });
  _applyAliasToMirror(priorId, successorId, at);
  await _syncMirror(db);

  let rekey = null;
  if (_rekeyEnabled()) {
    try {
      rekey = await db.hubRoleStoreMutate('successorRekey', { priorId, successorId, at });
    } catch (error) {
      // The alias ROW is already durable, so a pointer re-key that could not run is not a lost proof:
      // it is reported, and the next recordAlias (or the boot heal) retries the idempotent re-key.
      _report('machine-identity-continuity: successor pointer re-key failed', error);
    }
  }
  return { ok: true, alias: (result && result.alias) || null, replayed: !!(result && result.replayed), rekey };
}

/**
 * RETRACT one durable alias edge — the
 * rollback of a FALSE successor. A `receive` edge written while a box was shutting down (a key id)
 * names no real succession, so `rollbackVerdict` retracts it after the row is moved back. This deletes
 * exactly ONE row through the store op (`aliasDrop`), rebuilds the in-memory mirror the module keeps
 * (so a synchronous `canonicalMachineId` no longer follows the false edge), and is IDEMPOTENT: a second
 * call removes nothing and reports `removed: false`.
 *
 * A false edge is RETRACTED, never rewritten — no `_applyAliasToMirror`/`recordAlias` is used here, so
 * the module never mints a new proof from a retraction.
 *
 * @param {{priorId:string, successorId:string, db:object}} args `db` is the owner surface
 *   (`{ hubRoleStoreMutate }`) — required, exactly as `recordAlias`.
 * @returns {Promise<{ok:true, removed:boolean}>}
 */
async function retractAlias(args = {}) {
  const priorId = _id(args.priorId);
  const successorId = _id(args.successorId);
  if (!priorId || !successorId) {
    throw continuityError('alias_invalid', 'priorId and successorId must be non-empty', 400);
  }
  const db = _storeOf(args.db);
  _db = db;
  const result = await db.hubRoleStoreMutate('aliasDrop', { priorId, successorId });
  _removeAliasFromMirror(priorId, successorId);
  await _syncMirror(db);
  return { ok: true, removed: !!(result && result.dropped) };
}

/** Drop the ONE edge from the in-memory mirror, BEFORE the full rebuild, so a rebuild fault can never
 *  leave the retracted edge readable. Only the exact `(priorId, successorId)` pair is dropped. */
function _removeAliasFromMirror(priorId, successorId) {
  if (!_mirror) return;
  const existing = _mirror.get(priorId);
  if (existing && existing.successorId === successorId) _mirror.delete(priorId);
}

/**
 * Boot heal: THIS machine reads its OWN lineage and records each local prior id as one of its
 * aliases (`proof: 'self'`), which re-keys any pointer that still names an older id of this machine.
 * DIRECTIONAL and cross-host-filtered by the store op — an edge minted across machines names ANOTHER
 * box and is never claimed. Idempotent: a second call records the same links (a replay) and re-keys
 * nothing.
 *
 * @param {{selfId:string, db:object}} args
 * @returns {Promise<{ok:true, selfId:string, healed:string[]}>}
 */
async function healSelfFromLineage(args = {}) {
  const selfId = _id(args.selfId);
  if (!selfId) return { ok: true, selfId: '', healed: [] };
  const db = _storeOf(args.db);
  _db = db;
  const result = await db.hubRoleStoreMutate('lineageSelfPrior', { selfId });
  const priorIds = (result && Array.isArray(result.priorIds) ? result.priorIds : []).map(_id).filter(Boolean);
  const healed = [];
  for (const priorId of priorIds) {
    if (priorId === selfId) continue;
    await recordAlias({ priorId, successorId: selfId, proof: 'self', db });
    healed.push(priorId);
  }
  return { ok: true, selfId, healed };
}

/**
 * Load the synchronous mirror from the durable rows.
 *
 * BOOT: a process that has written nothing
 * this lifetime returns every id as its own canonical id, so after a restart a reader over
 * `canonicalMachineId` sees NO aliases. The lead calls this once at boot with the owner surface
 * (`refreshAliasMirror({ db })`) so the mirror reflects rows written by an EARLIER process.
 *
 * @param {{db?:object}} [args] `db` = the owner surface (`{ hubRoleStoreMutate }`). When given it is
 *   remembered and loaded from; when omitted the surface the last write recorded is used (today's
 *   behavior), and `null` is returned if no write has happened yet.
 * @returns {Promise<Map|null>}
 */
async function refreshAliasMirror(args = {}) {
  const db = args && args.db ? _storeOf(args.db) : _db;
  if (!db) return null;
  _db = db;
  await _syncMirror(db);
  return _mirror;
}

/** The owner surface `{ hubRoleStoreMutate }` the boot load or the last write handed this module, or null. */
function ownerSurface() {
  return _db;
}

/** Test seam: forget the mirror and the remembered owner surface. */
function _resetForTests() {
  _mirror = null;
  _db = null;
}

module.exports = {
  recordAlias,
  retractAlias,
  canonicalMachineId,
  aliasesOf,
  healSelfFromLineage,
  refreshAliasMirror,
  ownerSurface,
  MAX_ALIAS_HOPS,
  ALIAS_PROOFS,
  _resetForTests,
};
