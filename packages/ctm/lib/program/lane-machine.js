'use strict';

// The ONE place a program lane's `machine_id` is turned into the id that decides "is this lane OURS?".
//
// WHY. A box that re-mints its CTM instance id is the SAME machine under a new id. A lane row
// written before the re-mint still names the OLD id, so a naive `machine_id === thisBox` read calls it
// remote and the reader never resumes it. lib/machine-identity-continuity.js#canonicalMachineId walks the
// PROVEN old→new aliases (the durable `machine_id_aliases` proof), so every program reader resolves the
// lane's id through it and an aliased lane reads as LOCAL on the successor box.
//
// The module is a LEAF — it requires only the continuity walk (which itself requires only
// ./env-flags) — and NEVER THROWS: a reader that cannot answer degrades to today's raw id, never a
// failed board. There is deliberately NO env flag: the canonical resolve is a pure fix (`canonicalMachineId`
// is a no-op when the process has recorded no alias), so there is nothing to switch off.

const { canonicalMachineId } = require('../machine-identity-continuity');

/**
 * The lane's machine id, resolved through the proven alias graph. `''` (this machine / no
 * machine) stays `''`; an id with no alias is its own canonical id; a re-minted id resolves to the
 * successor. PURE and synchronous — no I/O, no database.
 *
 * @param {string|null|undefined} machineId
 * @returns {string}
 */
function canonicalLaneMachineId(machineId) {
  const raw = machineId === null || machineId === undefined ? '' : String(machineId);
  if (!raw) return '';
  try {
    return canonicalMachineId(raw);
  } catch {
    // expected: a continuity fault degrades to the raw id (exactly today's reading), never a throw —
    // a lane read must not fail a board.
    return raw;
  }
}

/**
 * Is this lane's machine UNKNOWN to the catalog? The board badges such a lane `machine_unknown`
 * (and the ledger emits `lane_machine_unknown`). TRUE only when a catalog can be asked and it
 * reports it has machines to know about, and the lane's RESOLVED id is neither this box nor one of
 * them — so a single-machine install (no catalog, or no machines) never reads every non-empty id as
 * unknown, and an aliased lane on the successor box reads local.
 *
 * Every catalog call is guarded: a faulty registry degrades to `false` ("nothing to claim"), never a
 * failed board. `options.catalog` is the owner (`lib/remote-machine-catalog.js`), duck-typed so a test
 * can pass a plain object.
 *
 * @param {{machineId?:string|null}|null|undefined} lane a lane row carrying `machineId`
 * @param {{catalog?:object}} [options] `catalog` = the machine catalog (`findMachine` / `isLocalOwnerId`
 *   / `hasEnabledMachines`)
 * @returns {boolean}
 */
function laneMachineUnknown(lane, options = {}) {
  const catalog = options ? options.catalog : null;
  const raw = lane && lane.machineId !== null && lane.machineId !== undefined ? String(lane.machineId) : '';
  const canonical = canonicalLaneMachineId(raw);
  if (!canonical) return false; // '' = this machine, or no machine at all — never unknown
  if (!catalog || typeof catalog.findMachine !== 'function') return false; // no catalog = no claim
  // This box first: the successor's own id, or a lineage-linked id, is LOCAL, never unknown.
  try {
    if (typeof catalog.isLocalOwnerId === 'function' && catalog.isLocalOwnerId(canonical)) return false;
  } catch {
    return false; // expected: a faulty identity read is not evidence of an unknown machine
  }
  // A catalog with no machines has nothing to contradict: a single-machine install must not read every
  // non-empty id as unknown (today's world, preserved byte-for-byte).
  try {
    if (typeof catalog.hasEnabledMachines === 'function' && catalog.hasEnabledMachines() !== true) return false;
  } catch {
    return false; // expected: a registry fault degrades the reader, never fails it
  }
  try {
    return !catalog.findMachine(canonical);
  } catch {
    return false; // expected: a catalog fault is not a claim that the machine is unknown
  }
}

module.exports = { canonicalLaneMachineId, laneMachineUnknown };
