'use strict';

// The stable
// box identity.
//
// THE PROBLEM THIS SOLVES. Today the source of a copied row is an *instance id*, and a recent
// cut-over re-minted every machine's id: a laptop's data sits under two ids, a work box's under
// many, and none of it resolves. A box_uuid is minted once per physical box, stored in
// `machine_self.box_uuid`, carried across a migrate/cut-over (installer identity-carry), and never
// derived from a hostname, an instance id or a fingerprint. The coordinator keeps
// `pool_box_ids(instance_id → box_uuid)`, so every id a box has ever used maps to one stable key.
//
// WHAT THIS MODULE OWNS
//   * `ensureBoxUuid(db)` — mint the box's own uuid ONCE (machine_self.box_uuid). Idempotent: a
//     non-empty value is returned untouched; only an empty/missing one is minted. Called at boot from
//     `_loadMachinePoolState` (server/parts/59-api-diagnostics-2.js), the same place the machine-self
//     cache loads, and the value is cached by lib/machine-self.js (`setBoxUuid`/`getBoxUuid`).
//   * `recordDeclaredBoxId` / `recordOwnerBoxLink` — file a member's uuid under its instance id, with
//     the provenance values ('declared' / 'owner').
//   * `propagateAliasProofs` — for every `machine_id_aliases` row, map the prior id to its (transitive)
//     successor's uuid with source 'alias_proof'.
//   * `resolveBoxUuid` — the reader: a direct row, else '' with source 'unknown'.
//
// THE ONE RULE THE READER MUST KEEP. `resolveBoxUuid` NEVER consults `instance_lineage`.
// That table holds a FALSE cross-host edge (a work box's prior id → the coordinator's id with
// cross_host=1) left by a false successor; walking it would map the work box's id to the
// coordinator's uuid, which is exactly the wrong answer the acceptance criterion forbids. Only
// `machine_id_aliases` — proof-carrying, and the same graph the pool already trusts — seeds
// `pool_box_ids`.
//
// SOURCE PRECEDENCE. `pool_box_ids.source` is one of 'declared' | 'owner' | 'alias_proof'. 'declared'
// and 'owner' are proven by a person or an authenticated link; 'alias_proof' is derived. So:
//   * an 'alias_proof' row is ALWAYS replaced by a proven one, never the other way round;
//   * two proven rows that disagree are a CONFLICT — the existing row is kept and a conflict entry is
//     returned; the code never guesses which of two proven answers is right.

const crypto = require('node:crypto');

// The alias graph's own hop ceiling (lib/machine-identity-continuity.js MAX_ALIAS_HOPS): a walk that
// exceeds it is a cycle or a corrupt graph — stop rather than loop.
const MAX_ALIAS_HOPS = 8;
// A uuid/source row is small; cap what a caller can hand us so a malformed body cannot store a novel.
const MAX_ID_LEN = 160;
const MAX_BOX_UUID_LEN = 128;
const PROVEN_SOURCES = new Set(['declared', 'owner']);

function _text(value, max) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function _nowOf(nowMs) {
  const n = Number(nowMs);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : Date.now();
}

/**
 * The box-DB replica flag, default ON in source (`MEMDA_BOX_DB_REPLICA !== '0'` is the
 * polarity used here, and boolFlag's falsy set makes '0' the only off token). Read through the ONE
 * flag parser (lib/env-flags.js) so this file never touches `process.env` itself (tools/flag-lint.js).
 */
function boxDbReplicaEnabled() {
  try {
    return require('./env-flags').boolFlag('MEMDA_BOX_DB_REPLICA', true);
  } catch {
    return true; // expected: no flag module in this tree ⇒ the default-ON polarity
  }
}

/**
 * The sender half lives in lib/machine-self.js (`boxUuidDeclaration`), NOT here: this
 * module mints INTO that cache and already requires it, so a reader here would close a lib→lib require
 * cycle (tools/dependency-lint.js). The flag it gates on is this one — `MEMDA_BOX_DB_REPLICA=0` sends no
 * declaration and the announce body stays byte-for-byte the earlier payload.
 */

// --- schema guards -------------------------------------------------------------------------------
// The migration module owns the DDL; it is re-run here so a caller never touches a column the boot has
// not created (the v63 pattern: db.js's getMachineSelf calls its own ensure before the SELECT).
const identitySchema = require('./migrations/v102-box-identity');

function _ensure(db) {
  if (!db) return false;
  try {
    identitySchema.ensureMachineSelfBoxUuid(db);
    identitySchema.ensurePoolBoxIdsTable(db);
    return true;
  } catch {
    return false; // expected: a pre-boot handle that cannot run DDL — the caller answers ''/unknown
  }
}

// --- box uuid ------------------------------------------------------------------------------------

/**
 * The box's own stable uuid. Mints `crypto.randomUUID()` ONCE and stores it when the row's value is
 * empty; a non-empty value is returned byte-for-byte and never re-minted ("minted exactly once").
 * Returns '' when there is no usable handle (the cache answers '' before boot, too).
 */
function ensureBoxUuid(db) {
  if (!_ensure(db)) return '';
  let row;
  try {
    row = db.prepare('SELECT box_uuid FROM machine_self WHERE id = 1').get();
  } catch {
    return ''; // expected: machine_self absent (pre-migration) — nothing to read or mint into
  }
  const existing = row && typeof row.box_uuid === 'string' ? row.box_uuid.trim() : '';
  if (existing) return existing;
  const minted = crypto.randomUUID();
  try {
    // The WHERE on DO UPDATE makes this a mint-once: a concurrent/earlier writer that already stored a
    // non-empty value is not overwritten (it does not match `box_uuid = ''`). A brand-new row takes
    // the minted value; every other column keeps its own default.
    db.prepare("INSERT INTO machine_self (id, box_uuid) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET box_uuid = excluded.box_uuid WHERE machine_self.box_uuid = ''")
      .run(minted);
  } catch {
    return ''; // expected: a read-only/pre-boot handle cannot mint — the caller retries next boot
  }
  try {
    const after = db.prepare('SELECT box_uuid FROM machine_self WHERE id = 1').get();
    return after && typeof after.box_uuid === 'string' ? after.box_uuid : '';
  } catch {
    return '';
  }
}

// --- pool_box_ids --------------------------------------------------------------------------------

function _rowFor(db, instanceId) {
  try {
    return db.prepare('SELECT instance_id, box_uuid, source, proven_at_ms FROM pool_box_ids WHERE instance_id = ?').get(instanceId) || null;
  } catch {
    return null; // expected: no pool_box_ids yet (pre-boot handle) ⇒ nothing recorded
  }
}

/**
 * One upsert with the source precedence above. Returns
 * `{ recorded, boxUuid, source, conflict?, kept? }`. Never throws.
 */
function _upsert(db, instanceIdRaw, boxUuidRaw, source, nowMs) {
  const instanceId = _text(instanceIdRaw, MAX_ID_LEN);
  const boxUuid = _text(boxUuidRaw, MAX_BOX_UUID_LEN);
  if (!instanceId || !boxUuid) return { recorded: false, boxUuid: '', source: 'unknown', invalid: true };
  if (!_ensure(db)) return { recorded: false, boxUuid: '', source: 'unknown', invalid: true };
  const existing = _rowFor(db, instanceId);
  if (existing && typeof existing.box_uuid === 'string' && existing.box_uuid) {
    const storedSource = String(existing.source || '');
    if (existing.box_uuid === boxUuid) {
      // Same answer. A DERIVED row's provenance is still upgraded by a proven source (a declaration
      // beats an alias proof even when both name the same uuid) — the header's "replaced by a proven
      // one" holds for the equal-uuid case too. Anything else is a no-op.
      if (!(PROVEN_SOURCES.has(source) && storedSource && !PROVEN_SOURCES.has(storedSource))) {
        return { recorded: false, unchanged: true, boxUuid, source: storedSource || source };
      }
    } else if (source === 'alias_proof' || PROVEN_SOURCES.has(storedSource)) {
      // Different answer. A derived ('alias_proof') row may be corrected by a proven source; two proven
      // rows that disagree are a conflict — keep what is stored and say so (never guess).
      return {
        recorded: false, conflict: true, boxUuid: existing.box_uuid, source: storedSource,
        kept: { boxUuid: existing.box_uuid, source: storedSource }, attempted: { boxUuid, source },
      };
    }
    // stored source is 'alias_proof', uuid differs, and the new source is proven ⇒ fall through.
  }
  try {
    db.prepare(`INSERT INTO pool_box_ids (instance_id, box_uuid, source, proven_at_ms) VALUES (?, ?, ?, ?)
      ON CONFLICT(instance_id) DO UPDATE SET box_uuid = excluded.box_uuid, source = excluded.source, proven_at_ms = excluded.proven_at_ms`)
      .run(instanceId, boxUuid, source, _nowOf(nowMs));
  } catch {
    return { recorded: false, boxUuid, source, invalid: true };
  }
  return { recorded: true, boxUuid, source };
}

/**
 * A member declared `boxUuid` for `instanceId` over an AUTHENTICATED pool link. The caller passes
 * the authenticated id — never an id taken unauthenticated from a request body. Runs the alias
 * propagation afterwards so an id with a proven successor resolves in the same pass.
 */
function recordDeclaredBoxId(db, { instanceId, boxUuid, nowMs } = {}) {
  const result = _upsert(db, instanceId, boxUuid, 'declared', nowMs);
  const propagated = propagateAliasProofs(db, { nowMs });
  return { ...result, propagated };
}

/** The owner confirmed `instanceId` belongs to `boxUuid` ('owner'). Runs the propagation too. */
function recordOwnerBoxLink(db, { instanceId, boxUuid, nowMs } = {}) {
  const result = _upsert(db, instanceId, boxUuid, 'owner', nowMs);
  const propagated = propagateAliasProofs(db, { nowMs });
  return { ...result, propagated };
}

/** Every `machine_id_aliases` row as a prior→successor map, or an empty map when unreadable. */
function _aliasEdges(db) {
  const edges = new Map();
  try {
    const rows = db.prepare('SELECT prior_id, successor_id FROM machine_id_aliases').all();
    for (const row of rows) {
      const prior = _text(row && row.prior_id, MAX_ID_LEN);
      const successor = _text(row && row.successor_id, MAX_ID_LEN);
      if (prior && successor && prior !== successor) edges.set(prior, successor);
    }
  } catch {
    return edges; // expected: no machine_id_aliases yet (pre-boot handle) ⇒ no proof to propagate
  }
  return edges;
}

/** The terminal id of the alias chain from `startId`, cycle-safe and bounded by MAX_ALIAS_HOPS. */
function _aliasTerminal(edges, startId) {
  let current = startId;
  const seen = new Set([current]);
  for (let hops = 0; hops < MAX_ALIAS_HOPS; hops += 1) {
    const next = edges.get(current);
    if (!next || seen.has(next)) break;
    seen.add(next);
    current = next;
  }
  return current;
}

/**
 * For every `machine_id_aliases` row, when the (transitive, cycle-safe) successor already
 * has a uuid in `pool_box_ids`, map the prior id to that same uuid with source 'alias_proof'. A
 * 'declared'/'owner' row is never overwritten by an 'alias_proof' row; a disagreement is reported as a
 * conflict entry and the stored row is kept.
 *
 * Returns `{ mapped, conflicts: [...] }`. Never throws.
 */
function propagateAliasProofs(db, { nowMs } = {}) {
  const result = { mapped: 0, conflicts: [] };
  if (!_ensure(db)) return result;
  const edges = _aliasEdges(db);
  if (edges.size === 0) return result;
  for (const priorId of edges.keys()) {
    // A prior id whose own row is already proven keeps it; the upsert decides, and reports a conflict
    // rather than overwriting.
    const terminal = _aliasTerminal(edges, priorId);
    if (terminal === priorId) continue; // a self-cycle proves nothing
    const proof = resolveBoxUuid(db, terminal);
    if (!proof || !proof.boxUuid) continue; // the successor has no uuid yet — nothing to map
    const outcome = _upsert(db, priorId, proof.boxUuid, 'alias_proof', nowMs);
    if (outcome.recorded || outcome.unchanged) result.mapped += outcome.recorded ? 1 : 0;
    if (outcome.conflict) {
      result.conflicts.push({
        instanceId: priorId, terminalId: terminal,
        kept: outcome.kept || null, attempted: outcome.attempted || null,
      });
    }
  }
  return result;
}

/**
 * Reader: the uuid recorded for `instanceId`, else `{ boxUuid: '', source: 'unknown' }`. Direct row
 * only — `instance_lineage` is DELIBERATELY never consulted (its cross-host edge is false).
 */
function resolveBoxUuid(db, instanceId) {
  const id = _text(instanceId, MAX_ID_LEN);
  if (!id || !_ensure(db)) return { boxUuid: '', source: 'unknown' };
  const row = _rowFor(db, id);
  const boxUuid = row && typeof row.box_uuid === 'string' ? row.box_uuid : '';
  if (!boxUuid) return { boxUuid: '', source: 'unknown' };
  return { boxUuid, source: String(row.source || 'unknown') };
}

/**
 * The BOOT entry point: mint/cache this box's own uuid and re-derive the
 * coordinator's alias proofs once. `db` is the core handle (`dbFor('machine_self')`, the same handle
 * the machine_self / machine_id_aliases / pool_box_ids rows live on); `machineSelfStore` is
 * lib/machine-self.js, whose cache the manifest path reads. Never throws — returns
 * `{ boxUuid, propagated }`, both empty/null when there is no usable handle (a pre-migration boot).
 */
function startBoxIdentity({ db, machineSelfStore } = {}) {
  const out = { boxUuid: '', propagated: null };
  try {
    out.boxUuid = ensureBoxUuid(db);
    if (machineSelfStore && typeof machineSelfStore.setBoxUuid === 'function') machineSelfStore.setBoxUuid(out.boxUuid);
    out.propagated = propagateAliasProofs(db, { nowMs: Date.now() });
  } catch {
    // expected: a boot with no core handle (pre-migration) — the cache keeps '' and nothing is minted
  }
  return out;
}

module.exports = {
  boxDbReplicaEnabled,
  ensureBoxUuid,
  startBoxIdentity,
  recordDeclaredBoxId,
  recordOwnerBoxLink,
  propagateAliasProofs,
  resolveBoxUuid,
  MAX_ALIAS_HOPS,
};
