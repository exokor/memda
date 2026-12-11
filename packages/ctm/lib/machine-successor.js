'use strict';

// A pool member
// that re-minted its CTM instance id (a data-dir move changed the host fingerprint) but kept its
// Ed25519 member key left the hub's pinned row for ever answering `machine_identity_mismatch`, and
// every signed peer call to it was refused `401 peer_sig_unknown_key` (the receiver's roster is keyed
// on the id). This module is the ONE place that RE-KEYS such a row: a pure verdict
// (`successorVerdict`) that accepts a successor only under the four rules below, and one writer
// (`rekeyMachineRow`) that sequences the row / pool-membership / hub-bridge-trust renames through each
// module's OWN writer.
//
// The re-key moves the `machines` row AND every
// other machine-keyed reference, or the dead id keeps drawing a second computer/session entry. That
// cascade is `rekeyMachineReferences` (below), called by `rekeyMachineRow` in the same re-key.
//
// Cycle safety: this module is required by lib/machine-registry/parts/01-probe-agent.js (its caller),
// so it must never require that file back, nor lib/hub-bridge-access.js (which the trust rename needs —
// bound late onto `./machine-registry/state` by lib/hub-bridge-peer.js instead). Its own requires are
// the leaves: `member-peer-probe` (the row's pinned-key reader), `env-flags`,
// `machine-pool` + `owner-mutation-disposition`, `atomic-write` (the catalog
// rewrite — fs/path/crypto only) and the state object. The core handle the cascade writes through is
// resolved from the caller's own db module, never required here.

const path = require('node:path');
const { peerKeyOf } = require('./member-peer-probe');
// The ONE instance-id shape test (a leaf). Every path that moves a row to a SUCCESSOR id consults it,
// so a malformed successor (a base64 member key, the empty-keyid sender bug) is refused before any write.
const { isWellFormedInstanceId, normalizedMachineRowId } = require('./instance-id-shape');
const flags = require('./env-flags');
const { dispatchOwnerMutation } = require('./owner-mutation-disposition');
const { atomicWriteFile } = require('../atomic-write');
// The leaf state object lib/hub-bridge-peer.js binds `renameTrustEntry` onto at load. Read
// LATE-BOUND per call, because it is the only way to reach the hub-bridge trust store without the
// `lib/**` cycle the dependency lint refuses; an unbound slot simply means "rename no trust entry".
const state = require('./machine-registry/state');
// The durable machine-id
// continuity. A leaf (it requires only ./env-flags), so requiring it here closes no lib/** cycle.
// Every write below is READ LATE (through the module object, per call) so a test can stub one op
// without replacing the whole module.
const continuity = require('./machine-identity-continuity');
// The stored-reference re-own pass,
// fired (detached) after a new alias is recorded and at the boot repair. A leaf over the shape grammar
// and the flag reader whose cache writes go through the owning modules — requiring it here closes no
// cycle (it never requires this module back).
const reown = require('./machine-id-reown');

// The migration tool's capability contract — the closed set of re-key operations this module
// exports. `own-rekey-v1` (rekeyOwnIdentity), `peer-reconcile-v1` (reconcilePeers) and
// `receive-proof-v1` (the receive-side prover lib/peer-identity.js installs). Frozen: a caller reads
// it, and never mutates the shared list.
const CAPABILITIES = Object.freeze(['own-rekey-v1', 'peer-reconcile-v1', 'receive-proof-v1']);

/** The catalog store's own file name (lib/remote-machine-catalog/init/01.js `LAST_GOOD_FILE`); duplicated
 *  so this module never loads the catalog store — the RE-KEY owns this file, the store owns its contents. */
const LAST_GOOD_FILE = 'remote-catalog-last-good.json';

// --- The instance-id GRAMMAR --------
//
// The predicate lives in the leaf lib/instance-id-shape.js (NO requires, so every writer can share ONE
// source without closing a `lib/**` cycle — this module is required by the machine-id continuity leaf
// and by machine-pool). This module RE-EXPORTS it unchanged, so its public API is byte-for-byte what
// it was; `tests/machine-successor-rekey-cascade.test.js` still pins the behaviour here.
const { INSTANCE_ID_RE, ED25519_SPKI_B64_PREFIX, toB64url, isInstanceIdShape } = require('./instance-id-shape');

/** The member keys a `rekeyMachineRow` call can see: its source row, the registry rows, any explicit. */
function _knownMemberKeys(options = {}) {
  const keys = [];
  const add = (value) => { if (typeof value === 'string' && value) keys.push(value); };
  add(peerKeyOf(options.row));
  const rows = Array.isArray(options.rows)
    ? options.rows
    : (options.deps && Array.isArray(options.deps.rows) ? options.deps.rows : []);
  for (const row of rows) add(peerKeyOf(row));
  for (const key of (Array.isArray(options.memberKeys) ? options.memberKeys : [])) add(key);
  return keys;
}

/**
 * PURE — no I/O, no clock, no store read. Decides whether the manifest `probe`
 * (already read by `_probeManifest` over the row's own URL with its pinned TLS leaf) PROVES that the
 * row was re-keyed to `probe.instanceId`.
 *
 * The check order is: `not_ok` -> `same_id` -> `unpinned_channel` -> `no_stored_key` ->
 * `key_mismatch` -> `no_lineage` -> `successor_row_exists`, so the FIRST rule that fails names the
 * reason.
 *
 * @param {{instanceId:string, lanTls?:object}} row                the pinned registry row
 * @param {{ok:boolean, instanceId?:string, identity?:object, peer?:object}} probe  one manifest read
 * @param {{url?:string, storedKey?:string, hasRow?:(id:string)=>boolean, rowIds?:Iterable<string>, rowKeyFor?:(id:string)=>string}} [ctx]
 * @returns {{ok:true, successorId:string, merged?:true}|{ok:false, reason:string}}
 */
function successorVerdict(row, probe, ctx = {}) {
  // Only an OK manifest read is a proof (a pin mismatch / an invalid body is not).
  if (!probe || probe.ok !== true) return { ok: false, reason: 'not_ok' };
  const fromId = _id(row && row.instanceId);
  const toId = _id(probe.instanceId);
  // The successor id must exist and differ; the same id is the ordinary success path, never a
  // re-key (and a blank successor names nothing to move to — reported as `not_ok`).
  if (!toId) return { ok: false, reason: 'not_ok' };
  if (!fromId) return { ok: false, reason: 'not_ok' };
  // A manifest that names a MEMBER KEY as its instance id is not a successor, whatever else
  // it proves — a re-key to it would move the row to a public key and strand the real id. Refuse first.
  if (!isWellFormedInstanceId(toId)) return { ok: false, reason: 'successor_id_malformed' };
  if (fromId === toId) return { ok: false, reason: 'same_id' };
  // A member key is PUBLIC, so key equality proves nothing on its own. The proof is only a proof
  // when the manifest came over the row's OWN PINNED LAN TLS channel — an `https://` url dialled under
  // a row that carries a LAN TLS pin (`ctx.url` is the url the manifest was actually read over).
  if (!_pinnedChannel(row, ctx)) return { ok: false, reason: 'unpinned_channel' };
  // The row's OWN pinned member key must be non-empty (a keyless row is `_refreshKeyFromManifest`'s
  // job, which never renames) and byte-equal to the manifest's published key.
  const storedKey = _id(ctx.storedKey !== undefined ? ctx.storedKey : peerKeyOf(row));
  if (!storedKey) return { ok: false, reason: 'no_stored_key' };
  const presentedKey = _id(probe.peer && probe.peer.memberKey);
  if (!presentedKey || presentedKey !== storedKey) return { ok: false, reason: 'key_mismatch' };
  // The manifest must NAME the row's id as its prior id, or inside its lineage.
  if (!_namesPrior(probe.identity, fromId)) return { ok: false, reason: 'no_lineage' };
  // A row for the successor id already existing is a collision — UNLESS it carries the
  // SAME member key, in which case both rows describe the same machine and the two are MERGED (B kept,
  // A dropped) instead of refused. A ctx that cannot name B's key (the pure callers of the old
  // contract) keeps today's refusal, byte-for-byte.
  if (_hasRow(ctx, toId)) {
    const existingKey = _id(typeof ctx.rowKeyFor === 'function' ? ctx.rowKeyFor(toId) : '');
    if (existingKey && existingKey === storedKey) return { ok: true, successorId: toId, merged: true };
    return { ok: false, reason: 'successor_row_exists' };
  }
  return { ok: true, successorId: toId };
}

/**
 * The ROLLBACK rule, PURE — no I/O, no
 * clock, no store read. It is the mirror of `successorVerdict` for the false successor: an
 * inbound request signed `keyid = member key` — a shutdown-time empty key id substituted by the signer —
 * re-keyed box-b's row to that key id. The row is WRONG, but `successorVerdict` can never undo
 * it — the box's manifest names its REAL id, never the key-shaped row id as a prior, so
 * every probe answers `no_lineage` for ever.
 *
 * This rule accepts IFF the manifest PROVES the row was renamed falsely: the probe is ok, answers a
 * well-formed id different from the row id, came over the row's OWN pinned channel, presents the row's
 * OWN member key, AND the durable alias proves a `receive` edge from the probe's id to the row's id (or
 * the row id is not a well-formed instance id at all — the key-shaped form always fails the shape check). A genuine
 * re-key (a `probe`/`owner`/`self` proof, with a row id that passes the shape check) is never undone.
 *
 * The check order names the FIRST failing rule: `not_ok` -> `unpinned_channel` -> `key_mismatch` ->
 * `no_false_alias` -> `successor_row_exists`.
 *
 * When a row for `restoreId` ALREADY
 * exists (the laptop shape — the false row beside the box's LIVE row), the two rows describe the same
 * machine IFF they carry the same member key (compared through `toB64url`, the same equal-key MERGE
 * defines for the forward path). Then the verdict carries `merged: true`, so the ONE writer keeps the
 * live row and only deletes the false one. A DIFFERENT key is a genuine collision and refuses with
 * `successor_row_exists`, writing nothing — the caller logs today's `no_lineage` refusal.
 *
 * @param {{instanceId:string, lanTls?:object}} row                 the pinned registry row (the false id)
 * @param {{ok:boolean, instanceId?:string, peer?:object}} probe    one manifest read
 * @param {{url?:string, storedKey?:string, aliasFor?:(priorId:string)=>({successorId:string, proof:string}|null),
 *          memberKeys?:string[], hasRow?:(id:string)=>boolean, rowIds?:Iterable<string>,
 *          rowKeyFor?:(id:string)=>string}} [ctx]
 * @returns {{ok:true, restoreId:string, merged?:true}|{ok:false, reason:'not_ok'|'unpinned_channel'|'key_mismatch'|'no_false_alias'|'successor_row_exists'}}
 */
function rollbackVerdict(row, probe, ctx = {}) {
  // (a) only an OK manifest read is a proof, and the id it answers must be a real instance id that is
  // NOT the row's own id (the ordinary success path, never a rollback).
  if (!probe || probe.ok !== true) return { ok: false, reason: 'not_ok' };
  const fromId = _id(row && row.instanceId);
  const restoreId = _id(probe.instanceId);
  if (!fromId || !restoreId || fromId === restoreId) return { ok: false, reason: 'not_ok' };
  if (!isInstanceIdShape(restoreId, { memberKeys: ctx.memberKeys })) return { ok: false, reason: 'not_ok' };
  // (b) the proof is only a proof over the row's OWN pinned LAN TLS channel.
  if (!_pinnedChannel(row, ctx)) return { ok: false, reason: 'unpinned_channel' };
  // (c) the key the probe presents must be the row's own stored key — normalised through `toB64url`
  // because the false re-key stored the base64url spelling and the manifest publishes standard base64.
  const storedKey = _id(ctx.storedKey !== undefined ? ctx.storedKey : peerKeyOf(row));
  const presentedKey = _id(probe.peer && probe.peer.memberKey);
  if (!storedKey || !presentedKey || toB64url(presentedKey) !== toB64url(storedKey)) {
    return { ok: false, reason: 'key_mismatch' };
  }
  // (d) EITHER the durable alias proves a FALSE `receive` edge from the probe's id to the row's id, OR
  // the row id is not a well-formed instance id at all (the key-shaped row always fails the shape check). Anything
  // else is a genuine re-key and stays.
  const alias = typeof ctx.aliasFor === 'function' ? ctx.aliasFor(restoreId) : null;
  const falseAlias = !!(alias && _id(alias.proof) === 'receive' && toB64url(alias.successorId) === toB64url(fromId));
  if (!falseAlias && isInstanceIdShape(fromId, { memberKeys: ctx.memberKeys })) {
    return { ok: false, reason: 'no_false_alias' };
  }
  // (e) a row for `restoreId` may ALREADY exist (the laptop shape — the false row beside the
  // box's live row). Same member key => the two rows are the same machine: accept as a MERGE, so the
  // ONE writer keeps the live row (the equal-key rule, seen from the rollback side) and only drops the
  // false one. A different (or unknowable) key is a genuine collision: refuse, writing nothing.
  if (_hasRow(ctx, restoreId)) {
    const existingKey = _id(typeof ctx.rowKeyFor === 'function' ? ctx.rowKeyFor(restoreId) : '');
    if (existingKey && toB64url(existingKey) === toB64url(storedKey)) return { ok: true, restoreId, merged: true };
    return { ok: false, reason: 'successor_row_exists' };
  }
  return { ok: true, restoreId };
}

/**
 * The ONE writer. Re-keys the row, its pool membership and its hub-bridge trust entry, each
 * through that module's own writer (never a raw file/SQL write). Returns the success shape the caller
 * logs; a missing writer for the ROW itself is the only hard failure (`{ok:false, code:'no_writer'}`),
 * because a trust/pool write that cannot run is a reference the caller leaves exactly as it was.
 *
 * ORDER: upsert the successor row FIRST, delete the old row SECOND — a crash
 * between the two leaves the machine still pinned (as the successor), never a window in which neither
 * row exists. `opts` carries `{reason, url}` AND the writer deps: `row` (the source row),
 * `upsertRow(row)` / `deleteRow(id)` / `renameMember(fromId,toId)` / `renameTrustEntry(fromId,toId)`.
 *
 * Between the row move and the two secondary renames, the machine-keyed REFERENCES the row move
 * leaves behind are moved too (`rekeyMachineReferences`, below) — `opts.db` is the caller's db module
 * (or raw handle) to write through, `opts.dataDir`/`opts.catalogPath` name the last-good catalog. The
 * cascade is idempotent and never throws, so a caller that wires no `db` (a unit test of the row
 * sequencing) is unchanged.
 *
 * With `opts.merged === true` the successor row ALREADY EXISTS (carrying the same member
 * key), so step 1 writes nothing — B is kept as it is — and only the old row is dropped. The result
 * then carries `merged:true`.
 *
 * `opts.proof === 'receive'` names the RECEIVE-side caller (lib/peer-identity.js's successor prover, an
 * inbound request rather than a probe) and makes the writer emit its own `via=receive` rename line —
 * there is no probed url to name. Every other caller logs for itself, exactly as before.
 *
 * The pool-member step prefers `opts.replaceMember(fromIds, toId)` (the encoding-normalising
 * writer) when `fromId` is not instance-id shaped — the key-shaped false id a rollback moves back is
 * stored in the pool file under either base64 spelling — and falls back to `opts.renameMember` when the
 * caller wired only that writer (a unit double).
 *
 * @returns {Promise<{ok:true, from:string, to:string, merged?:true}|{ok:false, code:string}>}
 */
async function rekeyMachineRow(fromId, toId, opts = {}) {
  const { row = null, upsertRow, deleteRow, renameMember, replaceMember, renameTrustEntry, merged = false, db = null, dataDir, catalogPath, fs = undefined, log } = opts;
  // A successor that is not a well-formed instance id — in particular a member-key-shaped
  // string — is REFUSED, writing nothing. This is the guard that would have stopped the
  // false successor at the ONE writer. Return convention: this module's `{ok:false, code}` shape
  // (`no_writer`/`no_row` already use `code`, not `reason`).
  if (!isInstanceIdShape(toId, { memberKeys: _knownMemberKeys(opts) })) return { ok: false, code: 'successor_id_malformed' };
  if (typeof upsertRow !== 'function' || typeof deleteRow !== 'function') return { ok: false, code: 'no_writer' };
  // 1) the row (owner write path) — FIRST, so the successor id is pinned before the old one drops.
  //    A MERGE keeps the successor row already there (same member key) and writes nothing.
  if (merged !== true) await upsertRow({ ...row, instanceId: toId });
  // 2) the old row — SECOND.
  await deleteRow(fromId);
  // 2b) The machine-keyed references left behind (session-group membership; the last-good catalog).
  // After the row move, so a crash before/during the cascade still leaves the machine reachable under
  // `toId` and the next sweep re-runs the cascade (idempotent). Never throws — a store that cannot be
  // reached degrades to "nothing moved" rather than failing the row move that already committed.
  await rekeyMachineReferences({ db, dataDir, catalogPath, fromId, toId, fs, log });
  // 3) + 4) the two secondary references; a module that is not loaded (its writer unbound) is SKIPPED
  // with no extra log line — the re-key itself already happened and is what the log line reports.
  //
  // A `fromId` that is NOT a well-formed instance id (the key-shaped false id a ROLLBACK moves
  // back) may be stored in the pool file under EITHER base64 spelling — the false incident wrote the
  // row id base64url while the pool member kept standard base64. The encoding-normalising `replaceMember`
  // is preferred there (it matches both spellings and dedupes); an ordinary id keeps byte-for-byte
  // `renameMember`. `toId` keeps the shape guard in BOTH writers.
  //
  // The `machines` row writer stores the id through `_hostedToken` (`normalizedMachineRowId`), which
  // COLLAPSES runs of `-`; so for a key whose base64url spelling contains `--` (about 1% of keys) the
  // stored row id is not `toB64url(key)` and `replaceMember([fromId])` alone would not clear the pool
  // member kept in standard base64. Hand it THIS row's own member key too, so its member is cleared in
  // every spelling. Only `opts.row`'s key: `_knownMemberKeys` also carries other rows' keys (for the
  // guard), and handing those to `replaceMember` would rewrite another machine's pool member.
  const fromIsInstanceId = isInstanceIdShape(fromId, { memberKeys: _knownMemberKeys(opts) });
  const ownKey = peerKeyOf(opts.row);
  if (!fromIsInstanceId && typeof replaceMember === 'function') await replaceMember(ownKey ? [fromId, ownKey] : [fromId], toId);
  else if (typeof renameMember === 'function') await renameMember(fromId, toId);
  if (typeof renameTrustEntry === 'function') await renameTrustEntry(fromId, toId);
  if (opts.proof === 'receive') _logRename(fromId, toId, 'receive', opts);
  return { ok: true, from: fromId, to: toId, ...(merged === true ? { merged: true } : {}) };
}

/**
 * The receive-side WRITER, kept exported for direct callers and tests only.
 *
 * The RECEIVE prover in
 * lib/peer-identity.js no longer calls this — an inbound request may only HINT a successor, and the
 * pinned-channel probe stays the one writer (`rekeyOrMismatch` -> `successorVerdict`). This function
 * is retained because tests exercise the writer's contract directly; `rekeyMachineRow` (through
 * `_rekeyWithAlias`) now refuses a non-instance-id successor with `successor_id_malformed`. An inbound
 * request signed `toId` proved by the row `fromRow` under the OLD id re-keys the row (plus its pool
 * membership and hub-bridge trust entry) by `rekeyMachineRow`, the ONE writer — and logs `via=receive`.
 *
 * @returns {Promise<{ok:true, from:string, to:string, merged?:true}|{ok:false, code:string}>}
 */
async function rekeyOnReceive(fromRow, toId, options = {}) {
  const fromId = _id(fromRow && fromRow.instanceId);
  const to = _id(toId);
  if (!fromId || !to || fromId === to) return { ok: false, code: 'no_row' };
  // The receive proof's `toId` is the signed keyid. A keyid that is not a plausible
  // instance id (a base64 member key, the empty-keyid sender bug) is refused here, BEFORE the writer.
  if (!isWellFormedInstanceId(to)) {
    _logRefusal(fromId, 'successor_id_malformed', options);
    return { ok: false, code: 'successor_id_malformed' };
  }
  const writers = _writers(fromRow, options);
  return _rekeyWithAlias(fromId, to, {
    ...writers,
    row: fromRow,
    reason: 'receive_proof',
    proof: 'receive',
    merged: options.merged === true,
    log: options.log,
    deps: options.deps,
    env: options.env,
  });
}

/**
 * The re-key hook: called from `_probeMachineManifest`'s `probe.ok && probe.instanceId !==
 * machine.instanceId` branch. Returns the SUCCESS probe `{...probe, url, renamedFrom}` when the row was
 * re-keyed, else TODAY'S mismatch verdict — with `detail: reason` on a rule refusal, and byte-identical
 * to today (no `detail`) when the flag is off.
 *
 * @param {object} machine  the pinned registry row (a `_machineView`)
 * @param {object} probe    `_probeManifest`'s ok result, now carrying `identity` + `peer`
 * @param {string} url      the row's own url this manifest was read over
 * @param {{deps?:object, env?:object, log?:Function}} [options]  `deps` is the probe sweep's own deps
 */
async function rekeyOrMismatch(machine, probe, url, options = {}) {
  const mismatch = (detail) => ({
    ok: false,
    code: 'machine_identity_mismatch',
    // The id that actually answered, so the health walk stamps identity_changed.
    ...(probe && probe.instanceId ? { observedInstanceId: String(probe.instanceId) } : {}),
    error: `manifest ${probe && probe.instanceId} != pinned ${machine && machine.instanceId}`, /* machine-id-ok: an identity-mismatch diagnostic compares the two ids; a label would hide which identity answered */
    ...(detail ? { detail } : {}),
  });
  // OFF restores today byte-for-byte — no verdict attempt, no log, no write.
  if (!_flagEnabled(options.env)) return mismatch('');
  const fromId = _id(machine && machine.instanceId);
  const rows = _rowsOf(options);
  const rowId = (entry) => _id(entry && (entry.instanceId || entry.instance_id));
  const ctx = {
    url,
    rowIds: rows.map(rowId).filter(Boolean),
    // The successor row's OWN stored key, so an equal-key collision is a merge, not a refusal.
    rowKeyFor: (id) => _id(peerKeyOf(rows.find((entry) => rowId(entry) === _id(id)))),
  };
  const verdict = successorVerdict(machine, probe, ctx);
  if (!verdict.ok) {
    // A `no_lineage` refusal is the ONLY place a FALSE successor can be healed — the
    // manifest answers the box's real id, so `successorVerdict` cannot prove the (key-shaped) row id
    // is a prior. Run the rollback rule; when it accepts, the row/membership/trust move BACK and the
    // false alias is retracted. A refusal logs the SAME `no_lineage` line and mismatch verdict as today.
    if (verdict.reason === 'no_lineage') {
      const rolledBack = await _tryRollback(machine, probe, url, options);
      if (rolledBack) return rolledBack;
    }
    _logRefusal(fromId, verdict.reason, options);
    return mismatch(verdict.reason);
  }
  const writers = _writers(machine, options);
  const result = await _rekeyWithAlias(fromId, verdict.successorId, {
    ...writers, reason: 'successor_manifest', url, row: machine, merged: verdict.merged === true,
    deps: options.deps, env: options.env, log: options.log,
  });
  if (!result.ok) {
    // The row writer the registry always has is missing (a caller that wired no `deps.db`) — a refusal,
    // once per row, never a throw.
    _logRefusal(fromId, 'no_writer', options);
    return mismatch('no_writer');
  }
  _logRename(fromId, verdict.successorId, url, options);
  return { ...probe, url, renamedFrom: fromId };
}

/**
 * The rollback WRITER behind the `no_lineage` branch of `rekeyOrMismatch`. It reads the
 * durable alias rows through the owner surface (`aliasList`) and runs the PURE `rollbackVerdict`; when
 * it accepts it:
 *
 *   1. RETRACTS the false edge FIRST (`continuity.retractAlias` with the alias row's OWN successor id),
 *      so the graph never holds real -> key -> real;
 *   2. then moves the row / pool member / hub-bridge-trust entry / cascade BACK through the SAME
 *      `_rekeyWithAlias` a forward re-key uses. That call records an alias key -> real; this is
 *      acceptable because the key id fails the shape check as a SUCCESSOR but is allowed as a PRIOR (`recordAlias`
 *      guards only the successor), and it is what makes `canonicalMachineId(realId) === realId` again.
 *
 * Refuses (returns `null`, retracting nothing) when no row writer is wired — a half-heal that retracted
 * the alias but could not move the row would be worse than today's refusal — or when the verdict refuses.
 * The caller then logs the same `no_lineage` refusal and mismatch verdict it logs today.
 *
 * @returns {Promise<object|null>} the success probe hash, or `null` on any refusal
 */
async function _tryRollback(machine, probe, url, options) {
  const falseId = _id(machine && machine.instanceId);
  const restoreId = _id(probe && probe.instanceId);
  if (!falseId || !restoreId || falseId === restoreId) return null;
  const writers = _writers(machine, options);
  if (typeof writers.upsertRow !== 'function' || typeof writers.deleteRow !== 'function') return null;
  const db = _ownerSurface(options);
  const aliases = await _readAliases(db);
  // The SAME registry rows `rekeyOrMismatch`'s collision check reads — a row for the real
  // id may already exist (the laptop shape), which turns the move into a MERGE of equal-key rows.
  const rows = _rowsOf(options);
  const rowId = (entry) => _id(entry && (entry.instanceId || entry.instance_id));
  const ctx = {
    url,
    storedKey: peerKeyOf(machine),
    memberKeys: _knownMemberKeys({ ...options, row: machine }),
    rowIds: rows.map(rowId).filter(Boolean),
    rowKeyFor: (id) => _id(peerKeyOf(rows.find((entry) => rowId(entry) === _id(id)))),
    aliasFor: (priorId) => aliases.find((entry) => _id(entry && entry.priorId) === _id(priorId)) || null,
  };
  const verdict = rollbackVerdict(machine, probe, ctx);
  if (!verdict.ok) return null;
  // 1) Retract the FALSE edge (prior = the real id, successor = the key, EXACTLY as stored) first.
  const aliasRow = ctx.aliasFor(verdict.restoreId);
  await _retractAliasBestEffort(verdict.restoreId, _id(aliasRow && aliasRow.successorId), db);
  // 2) Move the row + cascade back, through the forward writer (records the key -> real alias). With
  // `merged` the live real-id row is KEPT as it is and only the false row is deleted.
  const result = await _rekeyWithAlias(falseId, verdict.restoreId, {
    ...writers, reason: 'rollback', url, row: machine, merged: verdict.merged === true,
    deps: options.deps, env: options.env, log: options.log,
  });
  if (!result.ok) return null;
  _logRollback(falseId, verdict.restoreId, options);
  return { ...probe, url, renamedFrom: falseId, rolledBack: true };
}

/** The durable alias rows through the owner surface, best-effort: a read fault names no alias (the
 *  fallback — a key-shaped row id — still heals the real incident). Never throws. */
async function _readAliases(db) {
  if (!db || typeof db.hubRoleStoreMutate !== 'function') return [];
  try {
    const result = await db.hubRoleStoreMutate('aliasList', {});
    return result && Array.isArray(result.aliases) ? result.aliases : [];
  } catch { /* expected: an alias read fault names no alias — the shape fallback still accepts */
    return [];
  }
}

/** Retract one false alias edge, never fatal: a fault is reported and the forward writer's own
 *  ID-FLAP delete still removes the edge in the same transaction that records the corrected one. */
async function _retractAliasBestEffort(priorId, successorId, db) {
  if (!priorId || !successorId || !db || typeof db.hubRoleStoreMutate !== 'function') return;
  try {
    await continuity.retractAlias({ priorId, successorId, db });
  } catch (error) {
    _warn('alias retract failed', error);
  }
}

/** Exactly one rollback line per heal. */
function _logRollback(falseId, restoreId, options) {
  _log(`[machine-relearn] machine=${falseId} outcome=rolled_back restored=${restoreId} via=probe`, options);
}

/**
 * The CASCADE half of the re-key. Moving the
 * `machines` row is not enough — every OTHER store keyed by the machine instance id still names the
 * dead id, and the Computers filter / session list then draws the box (and its sessions) TWICE. This is
 * the ONE function that moves/clears them, for the three stores the re-key can reach without a cycle:
 *
 *   1. core.db `session_group_members.machine` — RE-KEYED under `toId`, merged on the
 *      `(machine, ctm_session_id)` primary key: a session the successor already holds keeps its NEW row
 *      (never a duplicate), and every other row moves. ONE `BEGIN IMMEDIATE` transaction on the core
 *      handle, so the table is all-or-nothing.
 *   2. `<dataDir>/remote-catalog-last-good.json` — the last-good session mirror is a CACHE keyed by
 *      machine id and is re-fetched, so the stale `fromId` entry is DROPPED (never merged into `toId`).
 *      Rewritten WHOLE temp+rename AFTER the SQL commits (`atomicWriteFile`), preserving `toId`'s entry.
 *   3. `<dataDir>/pool-uplink-origins.json` — the REMEMBERED relay origins are merged from
 *      `fromId` onto `toId` (`toId` first) and `fromId`'s key is deleted, so a re-minted member keeps the
 *      one off-LAN address its row may have lost. The store guards its own I/O; a missing file is a no-op.
 *
 * NEVER THROWS. A store that cannot be reached degrades to "that store moved nothing" — the row move
 * already committed, and a cascade fault must not turn a successful re-key into a probe failure.
 *
 * NO REAL-HOME FALLBACK (deliberate): an unresolvable catalog path is `''` → `catalog: 'absent'`, and an
 * unresolvable data dir moves no origin memory, so a caller that named no world (`db` with no
 * `getDbPath`, no `dataDir`/`catalogPath`) can never read or write a real `~/.memda` file. The path is
 * resolved from the caller's OWN world only: an explicit `catalogPath`, else `dataDir`, else
 * `dirname(db.getDbPath())` / `dirname(handle.name)`.
 *
 * Exported so the installer's repair path can reuse it for a box's OWN re-mint (the installer would
 * call `rekeyMachineReferences({ db, dataDir, fromId: <dead id>, toId: <fresh id> })` after it re-mints).
 *
 * @param {{db?:object, dataDir?:string, catalogPath?:string, fromId:string, toId:string,
 *          fs?:object, log?:Function}} [args]
 * @returns {Promise<{tables:{session_group_members:number}, catalog:'dropped'|'absent',
 *           origins:'rekeyed'|'absent'}>}
 */
async function rekeyMachineReferences({ db = null, dataDir, catalogPath, fromId, toId, fs = undefined, log } = {}) {
  const from = _id(fromId);
  const to = _id(toId);
  const tables = { session_group_members: 0 };
  if (!from || !to || from === to) return { tables, catalog: 'absent', origins: 'absent' };

  // 1) the SQL references, one transaction on the caller's own core handle.
  const handle = _resolveCoreDb(db);
  if (handle) {
    try {
      tables.session_group_members = _rekeyGroupMembers(handle, from, to);
    } catch (error) {
      _cascadeLog(log, from, 'session_group_members', error);
    }
  }

  // 2) the JSON cache, rewritten after the SQL commit (temp + rename).
  let catalog = 'absent';
  try {
    catalog = await _dropLastGoodKey({ filePath: _lastGoodPath({ dataDir, catalogPath, db, handle }), fromId: from, fs });
  } catch (error) {
    _cascadeLog(log, from, 'last_good', error);
  }

  // 3) the remembered relay origins, through the store's own guarded writer. The data dir is
  //    resolved EXACTLY as step 2 resolves it; an unresolvable dir moves nothing (no real-home fallback).
  let origins = 'absent';
  const originDir = _dataDirOf({ dataDir, db, handle });
  if (originDir) {
    try {
      const moved = require('./pool-uplink-origin-memory').rekeyRememberedOrigins(from, to, { dataDir: originDir });
      origins = moved ? 'rekeyed' : 'absent';
    } catch (error) {
      _cascadeLog(log, from, 'origin_memory', error);
    }
  }
  return { tables, catalog, origins };
}

/** The caller's data dir for the on-disk JSON stores: its explicit `dataDir`, else its own db path. */
function _dataDirOf({ dataDir, db, handle }) {
  try {
    return dataDir ? String(dataDir) : _dbDirOf(db, handle);
  } catch {
    return ''; // expected: an unusable dir argument names no world — move no store
  }
}

/** The caller's core handle: its db module's core domain, its `getDb()`, or a raw handle. Never throws. */
function _resolveCoreDb(db) {
  if (!db || typeof db !== 'object') return null;
  try {
    if (typeof db.getDomainDb === 'function') return db.getDomainDb('core') || null;
    if (typeof db.getDb === 'function') return db.getDb() || null;
  } catch { /* expected: a module mid-boot, or a test double without a handle — no core db to write */
    return null;
  }
  return typeof db.prepare === 'function' ? db : null;
}

/** The two statements that re-key `session_group_members`. The DELETE first, so the move cannot collide. */
const SQL_MEMBER_MOVE = 'UPDATE session_group_members SET machine = @to WHERE machine = @from';
// The MERGE: drop the OLD row only where the successor ALREADY holds that session (its NEW row wins),
// so the move below can never hit the (machine, ctm_session_id) primary key.
const SQL_MEMBER_DROP_DUP = `DELETE FROM session_group_members
  WHERE machine = @from AND ctm_session_id IN (SELECT ctm_session_id FROM session_group_members WHERE machine = @to)`;

/**
 * Re-key one machine's group membership: DROP the rows the successor already holds for the same session
 * (the merge — `toId`'s row wins), then MOVE the rest. Returns the number of rows changed. One
 * transaction when the handle has one (`BEGIN IMMEDIATE`), so a failure leaves the table untouched.
 */
function _rekeyGroupMembers(handle, from, to) {
  if (!_hasTable(handle, 'session_group_members')) return 0;
  const move = () => {
    let changed = 0;
    changed += handle.prepare(SQL_MEMBER_DROP_DUP).run({ to, from }).changes || 0;
    changed += handle.prepare(SQL_MEMBER_MOVE).run({ to, from }).changes || 0;
    return changed;
  };
  return typeof handle.transaction === 'function' ? handle.transaction(move).immediate() : move();
}

// Expose the ONE group-membership writer to the alias re-own pass (lib/machine-id-reown.js)
// through the SHARED state leaf, exactly as lib/hub-bridge-peer.js binds `renameTrustEntry` — so that
// pass re-applies the SAME drop-dup-then-move instead of a second, PK-colliding UPDATE, without a
// `require` edge from the re-own leaf back here (which would close a lib cycle).
state.rekeyGroupMembers = _rekeyGroupMembers;

/** Does `handle` carry `name`? (An ensure-only table a database that never opened a group does not have.) */
function _hasTable(handle, name) {
  try {
    return !!handle.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  } catch { /* expected: a non-sqlite double answers no schema — read it as "no table to re-key" */
    return false;
  }
}

/** The last-good catalog file for the caller's own world, or '' when it names none. Never throws. */
function _lastGoodPath({ dataDir, catalogPath, db, handle }) {
  try {
    if (catalogPath) return path.resolve(String(catalogPath));
    const dir = _dataDirOf({ dataDir, db, handle });
    return dir ? path.join(path.resolve(dir), LAST_GOOD_FILE) : '';
  } catch { /* expected: an unusable path argument names no catalog — report absent, never throw */
    return '';
  }
}

/** `dirname` of the caller's database file: the db module's `getDbPath()`, else the core handle's `.name`. */
function _dbDirOf(db, handle) {
  try {
    if (db && typeof db.getDbPath === 'function') {
      const p = db.getDbPath();
      if (p) return path.dirname(String(p));
    }
  } catch { /* expected: a module mid-boot names no path — fall through to the handle's own name */
  }
  try {
    if (handle && typeof handle.name === 'string' && handle.name) return path.dirname(handle.name);
  } catch { /* expected: an in-memory handle has no file path — no directory to resolve */
  }
  return '';
}

/**
 * Drop `fromId`'s entry from the last-good catalog file (whole-file temp+rename), preserving every
 * other key. `'dropped'` when the file held the OLD key and was rewritten; `'absent'` when there is no
 * path, no readable/valid file, or no OLD key (nothing to drop — the file is a cache, re-fetched).
 */
async function _dropLastGoodKey({ filePath, fromId, fs }) {
  if (!filePath) return 'absent';
  const fsp = (fs && fs.promises) || require('node:fs/promises');
  let raw;
  try {
    raw = await fsp.readFile(filePath, 'utf8');
  } catch { /* expected: a missing/older hub has no catalog file — nothing to drop */
    return 'absent';
  }
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch { /* expected: an unreadable catalog is left for its own writer to replace — nothing to drop */
    return 'absent';
  }
  if (!parsed || typeof parsed !== 'object' || parsed.v !== 1 || !parsed.machines || typeof parsed.machines !== 'object') return 'absent';
  if (!Object.prototype.hasOwnProperty.call(parsed.machines, fromId)) return 'absent';
  delete parsed.machines[fromId];
  await atomicWriteFile(filePath, JSON.stringify({ v: 1, machines: parsed.machines }));
  return 'dropped';
}

/** One `cascade_refused` line per fault (never throw): a reference that could not move is evidence. */
function _cascadeLog(log, fromId, store, error) {
  const sink = typeof log === 'function' ? log : null;
  if (!sink) return;
  try {
    sink(`[machine-relearn] machine=${fromId} outcome=cascade_refused store=${store} reason=${_id(error && (error.code || error.message)) || 'error'}`);
  } catch { /* expected: a logging fault never fails a probe */ }
}

/** The re-key gate. `env` is a caller's own map (a test's) or `process.env`; the reader's own parser. */
function _flagEnabled(env) {
  try {
    return flags.machineSuccessorRekeyEnabled(env) !== false;
  } catch { /* expected: a flag-registry fault must not block a probe — the ON default stands */
    return true;
  }
}

/** The registry rows for the collision check, from the probe's own deps (never a second store). */
function _rowsOf(options) {
  const db = options.deps && options.deps.db;
  if (Array.isArray(options.rows)) return options.rows;
  if (db && typeof db.listMachineRows === 'function') return db.listMachineRows() || [];
  return [];
}

/** Build the writers from the probe's deps (+ any test/injection override on `options`). */
function _writers(machine, options) {
  const db = options.deps && options.deps.db;
  const upsertRow = options.upsertRow
    || (db && typeof db.upsertMachineRow === 'function'
      ? (row) => dispatchOwnerMutation(db, 'upsertMachineRow', [row], 'machine successor rekey')
      : null);
  const deleteRow = options.deleteRow
    || (db && typeof db.deleteMachineRow === 'function'
      ? (id) => dispatchOwnerMutation(db, 'deleteMachineRow', [id], 'machine successor rekey')
      : null);
  const pool = options.machinePool || (options.deps && options.deps.machinePool) || _safePool();
  const renameMember = options.renameMember
    || (pool && typeof pool.renameMember === 'function' ? (from, to) => pool.renameMember(from, to) : null);
  // The encoding-normalising member writer, preferred when `fromId` is not instance-id shaped.
  const replaceMember = options.replaceMember
    || (pool && typeof pool.replaceMember === 'function' ? (fromIds, to) => pool.replaceMember(fromIds, to) : null);
  const bound = state.renameTrustEntry;
  const renameTrustEntry = options.renameTrustEntry
    || (typeof bound === 'function' ? (from, to) => bound(from, to) : null);
  // The cascade's own deps — the same db module the row writers use, plus an optional explicit
  // world (`dataDir`/`catalogPath`) and an fs double. Absent, `rekeyMachineReferences` is a no-op.
  const cascade = {
    db: db || null,
    dataDir: options.dataDir || (options.deps && options.deps.dataDir),
    catalogPath: options.catalogPath,
    fs: options.fs,
    log: options.log || (options.deps && options.deps.log),
  };
  return { upsertRow: upsertRow || undefined, deleteRow: deleteRow || undefined, renameMember: renameMember || undefined, replaceMember: replaceMember || undefined, renameTrustEntry: renameTrustEntry || undefined, ...cascade };
}

/** The pool singleton, or `null` when its module cannot load (a probe never fails for want of a pool). */
function _safePool() {
  try {
    return require('./machine-pool').getMachinePool();
  } catch { /* expected: no pool module is "not a member of any pool", never a probe failure */
    return null;
  }
}

// --- durable alias on every proven re-key --------------------------------------------------------

/**
 * The ONE row writer plus its durable alias. Behaviour-identical to `rekeyMachineRow` for the row /
 * pool / trust writes; on success it additionally records the PROVEN old→new link (`recordAlias`) so
 * every current-owner pointer that still names the dead id is re-keyed. The alias write is
 * best-effort: a fault is REPORTED (`console.error`, with the ids and the error) and never undoes or
 * fails the row re-key. Gated the same way the row re-key is (`_flagEnabled`); the pointer
 * re-key inside `recordAlias` carries its own `CTM_SUCCESSOR_POINTER_REKEY` gate.
 *
 * @param {string} fromId  the row's stored (prior) id
 * @param {string} toId    the proven successor id
 * @param {object} options `rekeyMachineRow`'s writer options PLUS `proof`, `db`/`deps.db` (the owner
 *   surface) and `env` (the feature-flag map)
 */
async function _rekeyWithAlias(fromId, toId, options = {}) {
  const result = await rekeyMachineRow(fromId, toId, options);
  if (result.ok !== true) return result;
  // The alias follows the SAME gate as the row re-key (off ⇒ no alias, no re-key, nothing new).
  if (!_flagEnabled(options.env)) return result;
  await _recordAliasBestEffort(fromId, result.to, options.proof === 'receive' ? 'receive' : 'probe', options);
  return result;
}

/**
 * The probe's MATCHING-id answer. Records the manifest's proven prior-id lineage as an alias
 * (best-effort, self-gated; never throws) and returns the probe verdict unchanged.
 */
async function acceptMatchingProbe(machine, probe, url, options = {}) {
  await recordProvenLineageAliases(machine, probe, url, options);
  return { ...probe, url };
}

/**
 * The PROVEN-LINEAGE alias recovery — the second, non-re-keying half of the durable identity.
 *
 * THE GAP IT CLOSES. A machine that re-minted A -> B may reach this box by a path that is NOT a
 * re-key: its roster row is learned from the coordinator's directory (`applyMemberUpsert`) or was
 * written by an older build, so the row already carries B while NO alias A->B is recorded. A manifest
 * read then answers `same_id`, `successorVerdict` refuses to re-key, and the lineage claim in the
 * manifest's `identity` block — the ONE proof that A and B are the same machine — is DROPPED. Every
 * current-owner pointer that still names A (a population coordinator pin) then names a dead id for
 * ever, and `desktop-pairing`'s coordinator lookup answers `coordinator_unknown`.
 *
 * WHAT MAKES IT A PROOF. Exactly the rules `successorVerdict` already applies to a successor: the
 * manifest was read over the row's OWN PINNED LAN TLS channel (`_pinnedChannel`) AND its published
 * member key is byte-equal to the row's stored key (`peerKeyOf`). Key equality alone proves nothing
 * (a member key is public); the pinned channel is what turns the lineage claim into evidence. An
 * unpinned row, an unpinned url, or a missing/mismatched key records NOTHING — an unproven id never
 * becomes an alias.
 *
 * Records each proven prior id -> the row's CURRENT id with proof `'probe'`, through the SAME
 * `recordAlias` path a re-key uses, so `successorRekey` re-keys the coordinator lists here too.
 * Idempotent and best-effort: a fault is reported and never thrown, and a replayed alias re-keys
 * nothing.
 *
 * @param {object} machine  the pinned registry row (its own id + pinned member key)
 * @param {{ok:boolean, instanceId?:string, identity?:object, peer?:object}} probe  one manifest read
 * @param {string} url      the url the manifest was actually read over
 * @param {{db?:object, deps?:object, env?:object, log?:Function}} [options]
 * @returns {Promise<{ok:boolean, currentId:string, recorded:string[], reason:string}>}
 */
async function recordProvenLineageAliases(machine, probe, url, options = {}) {
  const none = (reason) => ({ ok: false, currentId: _id(probe && probe.instanceId), recorded: [], reason });
  if (!probe || probe.ok !== true) return none('not_ok');
  // The same gate as every other durable write — off means today's behaviour, nothing written.
  if (!_flagEnabled(options.env)) return none('flag_off');
  const currentId = _id(probe.instanceId) || _id(machine && machine.instanceId);
  if (!currentId) return none('not_ok');
  // The pinned LAN TLS channel is what turns the manifest's claim into proof.
  if (!_pinnedChannel(machine, { url })) return none('unpinned_channel');
  // The row's own pinned member key must be present and byte-equal to the manifest's.
  const storedKey = _id(peerKeyOf(machine));
  const presentedKey = _id(probe.peer && probe.peer.memberKey);
  if (!storedKey || presentedKey !== storedKey) return none('key_mismatch');
  const priors = _identityPriorIds(probe.identity).filter((id) => id && id !== currentId);
  const recorded = [];
  for (const priorId of priors) {
    await _recordAliasBestEffort(priorId, currentId, 'probe', options);
    recorded.push(priorId);
  }
  return { ok: true, currentId, recorded, reason: recorded.length ? '' : 'no_prior' };
}

/**
 * Every prior id a manifest `identity` block names: `priorInstanceId`/`prior_instance_id`, plus each
 * entry of `lineage` (a bare id string, or the object form — matched on its PRIOR id). Distinct,
 * order-preserving. The SAME shapes `_namesPrior` accepts, so the two cannot drift.
 */
function _identityPriorIds(identity) {
  const out = [];
  const push = (value) => {
    const id = _id(value);
    if (id && !out.includes(id)) out.push(id);
  };
  if (!identity || typeof identity !== 'object') return out;
  push(identity.priorInstanceId);
  push(identity.prior_instance_id);
  const lineage = identity.lineage;
  if (!lineage) return out;
  if (typeof lineage === 'string') {
    for (const entry of lineage.split(/[\s,]+/)) push(entry);
    return out;
  }
  const entries = Array.isArray(lineage) ? lineage : [lineage];
  for (const entry of entries) {
    if (typeof entry === 'string') { push(entry); continue; }
    if (entry && typeof entry === 'object') { push(entry.priorInstanceId); push(entry.prior_instance_id); }
  }
  return out;
}

/**
 * Record the alias and, when the pointer re-key actually changed something, refresh the two
 * in-process owner caches so the manifest/ETag path stops publishing the dead id immediately. Never
 * throws: the caller's row re-key already succeeded, so every fault here is reported and swallowed.
 */
async function _recordAliasBestEffort(fromId, toId, proof, options = {}) {
  if (!fromId || !toId || fromId === toId) return;
  const db = _ownerSurface(options);
  if (!db) {
    _reportAliasFailure(fromId, toId, new Error('the hub-role owner store is not available'));
    return;
  }
  let result = null;
  try {
    result = await continuity.recordAlias({ priorId: fromId, successorId: toId, proof, db });
  } catch (error) {
    _reportAliasFailure(fromId, toId, error);
    return;
  }
  if (_rekeyChanged(result && result.rekey)) await _refreshRoleCaches();
  // Re-own every STORED reference that still names the prior id (the three current-owner
  // pointers `successorRekey` moves are already handled above; this rewrites the ownership columns it
  // leaves — session owners/hosts, lease holders, ask targets, folder/prompt owners, group membership —
  // and folds the two JSON caches). DETACHED: never blocks the probe, and a fault is reported only.
  _fireReown(db, [{ priorId: fromId, successorId: result.to }], options);
}

/** Fire-and-forget the re-own pass; a fault is reported, never thrown into the caller's await. */
function _fireReown(db, aliases, options = {}) {
  try {
    void reown.reownAliasedReferences({
      db,
      aliases,
      log: options.log || (options.deps && options.deps.log),
      env: options.env,
      dataDir: options.dataDir || (options.deps && options.deps.dataDir),
      catalogPath: options.catalogPath,
    }).catch((error) => _warn('reown pass failed', error));
  } catch (error) {
    _warn('reown pass could not start', error);
  }
}

/**
 * The owner surface `{ hubRoleStoreMutate }` a re-key needs — the SAME object lib/hub-role.js's
 * configure receives (server/init/13.js sets `db: S.dbModule`), remembered by the continuity module at boot.
 * Prefer a caller-injected `db`/`deps.db` (the probe ring and the receive prover already carry it, and
 * a test injects a double); fall back to the module hub-role itself is configured with. Returns a
 * surface only when it can actually serve the op, else `null` (the caller reports and moves on).
 */
function _ownerSurface(options = {}) {
  const injected = options.db || (options.deps && options.deps.db);
  if (injected && typeof injected.hubRoleStoreMutate === 'function') return injected;
  // The boot step (server/parts/59-api-diagnostics-2.js `_healIdentityContinuity`) hands the owner
  // surface to the continuity module, which remembers it. Reading it from there keeps this module
  // free of a static edge to db-owner-client (and db.js's whole closure) — test-reach ratchet.
  const remembered = continuity.ownerSurface();
  return remembered && typeof remembered.hubRoleStoreMutate === 'function' ? remembered : null;
}

/** A `successorRekey` `{changed:{responsibilities,coordinator,hubRole}}` result carrying any change. */
function _rekeyChanged(rekey) {
  const changed = rekey && rekey.changed;
  if (!changed || typeof changed !== 'object') return false;
  return (Array.isArray(changed.responsibilities) && changed.responsibilities.length > 0)
    || changed.coordinator === true || changed.hubRole === true;
}

/** Re-read the two owner caches a pointer re-key can move; each is best-effort and reported on fault. */
async function _refreshRoleCaches() {
  try {
    await require('./hub-role').load();
  } catch (error) {
    _warn('hub-role cache refresh failed', error);
  }
  try {
    await require('./population-configuration').load();
  } catch (error) {
    _warn('population configuration cache refresh failed', error);
  }
}

/** Report a failed alias write (or cache refresh) — never silent, never fatal to the row re-key. */
function _reportAliasFailure(fromId, toId, error) {
  console.error(
    `[identity-continuity] alias record failed prior=${fromId} successor=${toId}: ${(error && error.message) || error}`,
    error,
  );
}

function _warn(line, error) {
  try {
    console.warn(`[identity-continuity] ${line}: ${(error && error.message) || error}`);
  } catch { /* expected: a logging fault never fails a re-key */ }
}

// --- the migration-tool contract -----------------------------------------------------------------

/**
 * Re-key THIS machine's own identity (a data-dir move re-minted the id on this box). The proof is
 * `self` — this process names its own successor — and the durable alias drives the pointer re-key
 * through the same `recordAlias`. Refuses a blank id or `fromId === toId` with `alias_invalid`.
 *
 * @param {{db:object, fromId:string, toId:string, log?:Function}} args
 * @returns {Promise<{ok:true, alias:object|null, rekey:object|null}|{ok:false, code:'alias_invalid', error:string}>}
 */
async function rekeyOwnIdentity(args = {}) {
  const log = typeof args.log === 'function' ? args.log : console.log;
  const fromId = _id(args.fromId);
  const toId = _id(args.toId);
  if (!fromId || !toId || fromId === toId) {
    const error = 'priorId and successorId must be non-empty and differ';
    _logLine(log, `[identity-continuity] rekey-own refused: ${error}`);
    return { ok: false, code: 'alias_invalid', error };
  }
  // This machine's OWN re-mint must never name a member key as its new id either — the
  // self proof is only as good as the shape of the id it moves to.
  if (!isWellFormedInstanceId(toId)) {
    const error = 'successorId is not a well-formed instance id';
    _logLine(log, `[identity-continuity] rekey-own refused: ${error}`);
    return { ok: false, code: 'successor_id_malformed', error };
  }
  const result = await continuity.recordAlias({ priorId: fromId, successorId: toId, proof: 'self', db: args.db });
  _logLine(log, `[identity-continuity] rekey-own prior=${fromId} successor=${toId}`);
  return { ok: true, alias: (result && result.alias) || null, rekey: (result && result.rekey) || null };
}

/**
 * Reconcile a set of peer rows: `verdictFor(row)` decides (a `successorVerdict`-shaped result), and a
 * proven successor is re-keyed through the ONE writer (`_rekeyWithAlias` — row + pool + trust + alias),
 * exactly as `rekeyOrMismatch` runs it. Fully injectable: no store, no clock, no network of its own.
 *
 * @param {{machines:object[], verdictFor:Function, db?:object, machinePool?:object, log?:Function}} args
 * @returns {Promise<Array<{id:string, verdict:'rekeyed'|'kept'|'refused', toId:string|null, reason:string|null}>>}
 */
async function reconcilePeers(args = {}) {
  const machines = Array.isArray(args.machines) ? args.machines : [];
  const verdictFor = typeof args.verdictFor === 'function' ? args.verdictFor : () => ({ ok: false, reason: 'no_verdict' });
  const log = typeof args.log === 'function' ? args.log : console.log;
  const deps = { db: args.db, machinePool: args.machinePool };
  const results = [];
  for (const row of machines) {
    const id = _id(row && row.instanceId);
    let verdict = null;
    try {
      verdict = await verdictFor(row);
    } catch (error) {
      verdict = { ok: false, reason: (error && error.code) || 'verdict_error' };
    }
    const toId = _id(verdict && verdict.successorId);
    if (!verdict || verdict.ok !== true || !toId || toId === id) {
      results.push({ id, verdict: 'kept', toId: null, reason: (verdict && verdict.reason) || null });
      continue;
    }
    // A verdict that names a malformed successor (a member key) is refused, never written.
    if (!isWellFormedInstanceId(toId)) {
      _logRefusal(id, 'successor_id_malformed', { log });
      results.push({ id, verdict: 'refused', toId, reason: 'successor_id_malformed' });
      continue;
    }
    // The SAME re-key `rekeyOrMismatch` runs, through the SAME wrapper (row + alias + cache refresh).
    const result = await _rekeyWithAlias(id, toId, {
      ..._writers(row, { deps }),
      reason: 'peer_reconcile', row, merged: verdict.merged === true, deps, db: args.db, log,
    });
    results.push(result.ok === true
      ? { id, verdict: 'rekeyed', toId, reason: null }
      : { id, verdict: 'refused', toId, reason: result.code || 'no_writer' });
  }
  return results;
}

/**
 * Announce a new identity to peers over the injected signed peer-control `call`. One peer's refusal
 * (or throw) never stops the others: the caller gets one row per peer. With the re-key hook on the peer side, the
 * signed call IS the proof that re-keys the caller there (`receive-proof-v1`).
 *
 * @param {{fromId:string, toId:string, peers:any[], call:Function}} args
 * @returns {Promise<Array<{peer:any, ok:boolean, code:string}>>}
 */
async function announceSuccessor(args = {}) {
  const peers = Array.isArray(args.peers) ? args.peers : [];
  const call = typeof args.call === 'function' ? args.call : null;
  const results = [];
  // Never announce a malformed successor id to peers — a receiver that trusted it would
  // re-key itself to a public key (the exact bug this module refuses and repairs).
  if (args.toId !== undefined && args.toId !== null && args.toId !== '' && !isWellFormedInstanceId(_id(args.toId))) {
    _logRefusal(_id(args.fromId), 'successor_id_malformed', { log: args.log });
    for (const peer of peers) results.push({ peer, ok: false, code: 'successor_id_malformed' });
    return results;
  }
  for (const peer of peers) {
    if (!call) {
      results.push({ peer, ok: false, code: 'no_call' });
      continue;
    }
    try {
      const result = await call(peer, 'machine.state', {});
      const ok = !!(result && result.ok === true);
      results.push({ peer, ok, code: ok ? '' : String((result && result.code) || '') });
    } catch (error) {
      results.push({ peer, ok: false, code: String((error && error.code) || '') });
    }
  }
  return results;
}

function _logLine(log, line) {
  try {
    log(line);
  } catch { /* expected: a logging fault never fails the contract */ }
}

// --- undo a re-key that wrote a MALFORMED successor ---------------------------------------------

/**
 * Repair, as a code path (never a hand DB edit), the state a malformed-successor re-key left behind.
 *
 * WHAT WENT WRONG. A sender signed with an EMPTY keyid, so lib/peer-sign.js `signRequest` put its
 * base64 SPKI member key in `keyid`. The receive prover proved the request with one member row's stored
 * key and re-keyed that row (plus its durable alias, its pool membership, its trust entry and every
 * current-owner pointer) to the KEY. The alias row (`machine_id_aliases.prior_id = <real id>`,
 * `successor_id = <the key>`) is the durable evidence of the damage; `recordAlias` and `aliasRecord`
 * now refuse to write another one, and this walks the ones already on disk.
 *
 * THE WALK, per malformed alias whose `priorId` IS well-formed:
 *   a. find the `machines` row the bad re-key produced — its id equals the raw successor, equals the
 *      successor NORMALISED the way the row writer stores ids (`normalizedMachineRowId`, the same
 *      transform as `db/parts/01-sync-outbox.js` `_hostedToken`), or its pinned `peer.memberKey` IS the
 *      successor. A row already under `priorId` means the machine was recreated there: leave rows alone;
 *   b. move that row back to `priorId` through the ONE writer (`rekeyMachineRow`) and the SAME writers
 *      the forward re-key used (`_writers`: row, pool membership, trust entry, `rekeyMachineReferences`),
 *      direction successor -> prior, and WITHOUT recording a new alias (`rekeyMachineRow` records none).
 *      `fromId` is the RAW successor, so the pool/trust/cascade renames match what the forward re-key
 *      wrote; the ROW delete still lands because `db.deleteMachineRow` normalises its own argument;
 *   c. re-key the current-owner pointers back (`successorRekey` prior=bad successor -> prior=priorId);
 *   d. drop exactly that alias row (`aliasDrop`);
 *   e. log one line per repair, never the key itself;
 *   f. refresh the alias mirror.
 *
 * IDEMPOTENT: a second run finds no malformed alias (or no row) and changes nothing. NEVER THROWS: a
 * fault on one alias is reported and the walk continues. Returns `{ok, repaired, dropped, priorIds}`.
 *
 * @param {{db:object, machinePool?:object, dataDir?:string, catalogPath?:string, log?:Function}} [args]
 *   `db` is the owner surface (`{ hubRoleStoreMutate, listMachineRows, upsertMachineRow,
 *   deleteMachineRow }`) — the server hands it `S.dbModule`.
 */
async function repairMalformedSuccessors(args = {}) {
  const db = args.db || null;
  const log = typeof args.log === 'function' ? args.log : console.log;
  const report = { ok: true, repaired: 0, dropped: 0, priorIds: [] };
  if (!db || typeof db.hubRoleStoreMutate !== 'function') {
    _logLine(log, '[identity-continuity] repair skipped: the hub-role owner store is not available');
    return report;
  }
  let aliases;
  try {
    const listed = await db.hubRoleStoreMutate('aliasList', {});
    aliases = Array.isArray(listed && listed.aliases) ? listed.aliases : [];
  } catch (error) {
    _warn('malformed-successor repair: alias list failed', error);
    return report;
  }
  const malformed = aliases.filter((alias) => {
    const priorId = _id(alias && alias.priorId);
    const successorId = _id(alias && alias.successorId);
    return priorId && successorId && isWellFormedInstanceId(priorId) && !isWellFormedInstanceId(successorId);
  });
  if (malformed.length === 0) return report;
  const rows = _rowsOf({ deps: { db } });
  const pool = args.machinePool || _safePool();
  for (const alias of malformed) {
    const priorId = _id(alias.priorId);
    const successorId = _id(alias.successorId);
    const at = Number.isFinite(Number(alias.provenAt)) ? Number(alias.provenAt) : Date.now();
    // (a) the row the bad re-key produced; a row already under priorId means "leave every row alone".
    const normalised = normalizedMachineRowId(successorId);
    const priorRowExists = rows.some((row) => _id(row && row.instanceId) === priorId);
    const target = priorRowExists ? null : rows.find((row) => {
      const id = _id(row && row.instanceId);
      return id === successorId || id === normalised || _id(peerKeyOf(row)) === successorId;
    }) || null;
    // (b) move the row back through the ONE writer, direction raw successor -> prior, no new alias.
    if (target) {
      const writers = _writers(target, {
        deps: { db, machinePool: pool },
        dataDir: args.dataDir,
        catalogPath: args.catalogPath,
        log,
      });
      try {
        const moved = await rekeyMachineRow(successorId, priorId, { ...writers, row: target, log });
        if (moved && moved.ok === true) report.repaired += 1;
      } catch (error) {
        _warn(`malformed-successor repair: row move prior=${priorId} failed`, error);
      }
    }
    // (c) the current-owner pointers back. `successorRekey` accepts the raw successor as its priorId
    //     (its id rule is "non-empty, no whitespace, <=160" — a base64 key qualifies).
    try {
      await db.hubRoleStoreMutate('successorRekey', { priorId: successorId, successorId: priorId, at });
    } catch (error) {
      _warn(`malformed-successor repair: pointer re-key prior=${priorId} failed`, error);
    }
    // (d) drop exactly that alias row.
    try {
      const dropped = await db.hubRoleStoreMutate('aliasDrop', { priorId, successorId });
      if (dropped && dropped.dropped) report.dropped += 1;
    } catch (error) {
      _warn(`malformed-successor repair: alias drop prior=${priorId} failed`, error);
    }
    report.priorIds.push(priorId);
    // (e) one line per repair — the malformed successor is never printed in full.
    _logLine(log, `[identity-continuity] repaired malformed successor prior=${priorId} (successor was not an instance id)`);
  }
  // (f) refresh the alias mirror so a synchronous `canonicalMachineId` read stops naming the bad edge.
  try {
    await continuity.refreshAliasMirror({ db });
  } catch (error) {
    _warn('malformed-successor repair: mirror refresh failed', error);
  }
  return report;
}

/** Exactly one `renamed` line per re-key. */
function _logRename(fromId, toId, url, options) {
  _log(`[machine-relearn] machine=${fromId} outcome=renamed successor=${toId} via=${_id(url)}`, options);
}

/** At most one `successor_refused` line per row per process (a refusals set on the shared state). */
function _logRefusal(fromId, reason, options) {
  const seen = state._successorRefusalLogged || (state._successorRefusalLogged = new Set());
  if (seen.has(fromId)) return;
  seen.add(fromId);
  _log(`[machine-relearn] machine=${fromId} outcome=successor_refused reason=${_id(reason) || 'unknown'}`, options);
}

function _log(line, options) {
  const sink = options.log || (options.deps && options.deps.log);
  try {
    if (typeof sink === 'function') sink(line);
    else console.log(line);
  } catch { /* expected: a logging fault never fails a probe */ }
}

/** The manifest names the row's id as its PRIOR id — `identity.priorInstanceId`, or inside
 *  `identity.lineage` (a bare string, or an object/list of objects under `priorInstanceId`). A lineage
 *  that names the row id as its NEW id is not a claim of succession, so it is NOT accepted. */
function _namesPrior(identity, id) {
  if (!identity || typeof identity !== 'object' || !id) return false;
  if (_id(identity.priorInstanceId) === id || _id(identity.prior_instance_id) === id) return true;
  const lineage = identity.lineage;
  if (!lineage) return false;
  if (typeof lineage === 'string') return lineage.split(/[\s,]+/).some((entry) => _id(entry) === id);
  const entries = Array.isArray(lineage) ? lineage : [lineage];
  return entries.some((entry) => _lineageNamesOne(entry, id));
}

/** One lineage entry: a bare id string, or the object form — matched ONLY on its PRIOR id. */
function _lineageNamesOne(entry, id) {
  if (typeof entry === 'string') return _id(entry) === id;
  if (!entry || typeof entry !== 'object') return false;
  return _id(entry.priorInstanceId) === id || _id(entry.prior_instance_id) === id;
}

/**
 * Is the channel this manifest was read over the row's PINNED LAN TLS one? Two conditions — the
 * url is `https://` (a plaintext dial presents no leaf to pin) AND the row carries a LAN TLS pin (a
 * non-empty `fingerprint` or `spki`). PURE: reads only its two arguments.
 */
function _pinnedChannel(row, ctx) {
  if (!/^https:\/\//i.test(_id(ctx && ctx.url))) return false;
  const pin = row && row.lanTls;
  if (!pin || typeof pin !== 'object' || Array.isArray(pin)) return false;
  return !!(_id(pin.fingerprint) || _id(pin.spki));
}

/** Does the registry already hold a row for `id`? (`ctx.rowIds` or `ctx.hasRow`, both pure.) */
function _hasRow(ctx, id) {
  if (!ctx) return false;
  if (typeof ctx.hasRow === 'function') return ctx.hasRow(id) === true;
  const ids = ctx.rowIds;
  if (!ids) return false;
  if (typeof ids.has === 'function') return ids.has(id);
  for (const entry of ids) if (_id(entry) === id) return true;
  return false;
}

function _id(value) {
  return String(value == null ? '' : value).trim();
}

/**
 * The manifest body's own `identity` block (`{priorInstanceId, lineage, …}`), read from the
 * same three body shapes `S.manifestInstanceId`/`_manifestPeer` accept — never a new request, never a
 * second parse. Exported so `_probeManifest`'s success result can carry it with ONE call.
 */
function _manifestIdentity(body) {
  const manifest = (body && (body.manifest || body.instance)) || body || {};
  return manifest.identity === undefined ? null : manifest.identity;
}

/** Test seam: clear the refusal set (module state lives on the shared state object). */
function _resetSuccessorStateForTests() {
  delete state._successorRefusalLogged;
}

module.exports = {
  // The instance-id grammar and its
  // member-key-shape refusal — the guard every successor write applies.
  INSTANCE_ID_RE,
  ED25519_SPKI_B64_PREFIX,
  isInstanceIdShape,
  successorVerdict,
  // The second, narrowly scoped rule — the rollback of a FALSE successor.
  rollbackVerdict,
  rekeyMachineRow,
  rekeyMachineReferences,
  // The ONE group-membership writer, exposed so the alias re-own pass (lib/machine-id-reown.js)
  // re-applies the SAME drop-dup-then-move instead of carrying a second, PK-colliding UPDATE.
  rekeyGroupMembers: _rekeyGroupMembers,
  rekeyOnReceive,
  rekeyOrMismatch,
  // The proven-lineage alias recovery for a row that ALREADY carries the successor id (so no
  // re-key runs and the manifest's lineage claim would otherwise be dropped).
  recordProvenLineageAliases,
  acceptMatchingProbe,
  _manifestIdentity,
  _resetSuccessorStateForTests,
  // The durable machine-id continuity, re-exported from the leaf so a caller (the boot heal,
  // a reader, the migration tool) reaches it through the SAME module that writes the aliases.
  recordAlias: continuity.recordAlias,
  canonicalMachineId: continuity.canonicalMachineId,
  aliasesOf: continuity.aliasesOf,
  healSelfFromLineage: continuity.healSelfFromLineage,
  refreshAliasMirror: continuity.refreshAliasMirror,
  // The boot repair for the state a malformed-successor re-key left behind. It lives here —
  // beside the continuity re-exports — because it drives the row move through THIS module's own writer
  // (`rekeyMachineRow` + `_writers`); the continuity leaf deliberately does not require back.
  repairMalformedSuccessors,
  // The migration-tool contract.
  CAPABILITIES,
  rekeyOwnIdentity,
  reconcilePeers,
  announceSuccessor,
  _ownerSurface,
};
