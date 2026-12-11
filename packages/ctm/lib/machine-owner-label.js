'use strict';

// The CTM
// server's binding of the ONE pure label policy (`@memda/shared/machine-owner-label`) to the machine
// registry and the machine-self store.
//
// It exists so a server reader never has to re-derive `name || id`: `machineOwnerName(id)` answers
// the owner-facing label for ANY reference (a session row, an ask card, a notification title, a
// refusal) and NEVER returns an instance id, a member key or a URL. Two rules ride on top of
// the shared policy:
//
//   * Every reference maps the id through `canonicalMachineId` first, so a renamed/re-minted
//     machine renders under its SUCCESSOR's label.
//   * This machine's own name comes from its own `machine_self.display_name` through the same
//     ladder, never from `os.hostname()` directly.
//
// Contract: synchronous, and it NEVER throws (a caller in a notification path cannot afford one).
// The registry (and the alias mirror) are read lazily so this module has no load-order dependency.

const {
  UNNAMED,
  ANOTHER,
  THIS,
  baseOwnerName,
  hostFromInstanceId,
  looksLikeMachineId,
} = require('@memda/shared/machine-owner-label');

function _text(value) {
  return value == null ? '' : String(value);
}

function _trim(value) {
  return _text(value).trim();
}

/** A reader kept out of the hot path by a try: a module that is not wired yet reads as ''. */
function _safe(read, fallback = '') {
  try {
    return read();
  } catch {
    return fallback; // expected: an unwired reader names no machine
  }
}

// The process db handle AND the registry's `listMachines`, injected once at server start
// (`server/init/03.js`, `S.dbModule` / `S.machineRegistry.listMachines`). Never a
// `require('./machine-registry')` here: that edge closed a `lib/**` dependency cycle
// (machine-registry.js -> parts/01-probe-agent.js -> machine-owner-label.js -> machine-registry.js). A
// static `require('../db')` would likewise pull db.js's whole forward closure into every test that names
// a machine (test-reach hubFilesOver25Pct 181 -> 243); the server's handle is db-owner-client.
let _db = null;
let _listMachines = null;

/**
 * Inject the process db handle and the registry `listMachines` that `ownerLabelledRows` (and so
 * `machineOwnerName`) reads by default. Both are optional: a process that never calls this (a unit
 * test, a script) reads no registry, and `ownerLabelledRows` answers `[]` rather than throwing.
 */
function configure(deps = {}) {
  const options = deps && typeof deps === 'object' ? deps : {};
  _db = options.db ? options.db : null;
  _listMachines = typeof options.listMachines === 'function' ? options.listMachines : null;
}

/**
 * The labelled rows. The registry's `listMachines` is read from `deps.listMachines`, else the handle
 * injected by `configure()`, and called with the resolved db handle. `deps.rows` lets a test drive the
 * read directly. A process with no registry (or no db) answers `[]` — never a throw.
 *
 * @param {{db?: object, listMachines?: Function, rows?: Array<object>}} [deps]
 * @returns {Array<object>} the machine view rows
 */
function ownerLabelledRows(deps = {}) {
  return _safe(() => {
    const options = deps && typeof deps === 'object' ? deps : {};
    if (Array.isArray(options.rows)) return options.rows;
    const db = options.db !== undefined ? options.db : _db;
    const list = typeof options.listMachines === 'function' ? options.listMachines : _listMachines;
    if (typeof list !== 'function') return [];
    const listed = list(db ? { db } : {});
    return Array.isArray(listed && listed.machines) ? listed.machines : [];
  }, []);
}

/** This machine's own instance id, or '' when the identity is not minted yet. Never throws. */
function selfInstanceId() {
  return _text(_safe(() => require('./hub-role').selfInstanceId(), ''));
}

/** This machine's own label, from its own `machine_self.display_name` through the label ladder. */
function selfOwnerName() {
  const self = _safe(() => require('./machine-self').current(), {});
  return baseOwnerName({
    baseDisplayName: self && self.displayName,
    instanceId: selfInstanceId(),
  });
}

/**
 * id -> owner-facing label. The id is mapped through `canonicalMachineId` first (a proven
 * successor's label wins), then matched against the labelled registry rows; this machine's own id
 * resolves through the machine-self store even when its row is absent from the read. An id no
 * row names resolves to `opts.fallback` (default `ANOTHER`). NEVER an id, key or URL; never throws.
 *
 * @param {string} id
 * @param {{fallback?: string, deps?: {db?: object, listMachines?: Function, rows?: Array<object>}}} [opts]
 * @returns {string}
 */
function machineOwnerName(id, opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const fallback = options.fallback === undefined ? ANOTHER : _text(options.fallback);
  const wanted = _trim(id);
  if (!wanted) return fallback;
  const canonical = _trim(_safe(() => require('./machine-identity-continuity').canonicalMachineId(wanted), wanted)) || wanted;
  const deps = options.deps && typeof options.deps === 'object' ? options.deps : {};
  const row = ownerLabelledRows(deps)
    .find((machine) => machine && _trim(machine.instanceId) === canonical);
  if (row) {
    const label = _trim(row.ownerLabel) || baseOwnerName(row);
    return label || fallback;
  }
  const selfId = selfInstanceId();
  if (selfId && canonical === selfId) return selfOwnerName() || fallback;
  return fallback;
}

/**
 * Label an object that already carries a name — a registry row, a manifest/meta block, an event
 * payload. Reads `ownerLabel`, then the name fields a payload may spell (`displayName`,
 * `machineName`, `machine_name`, `baseDisplayName`); a value that is itself an id is skipped,
 * and the object's id field is resolved through `machineOwnerName`. Never throws.
 *
 * @param {object} rowOrMeta
 * @param {{fallback?: string, deps?: {db?: object}}} [opts]
 * @returns {string}
 */
function ownerNameOf(rowOrMeta, opts = {}) {
  const source = rowOrMeta && typeof rowOrMeta === 'object' ? rowOrMeta : {};
  const direct = [
    source.ownerLabel,
    source.displayName,
    source.machineName,
    source.machine_name,
    source.baseDisplayName,
  ];
  for (const candidate of direct) {
    const name = _trim(candidate);
    if (name && !looksLikeMachineId(name)) return name;
  }
  const id = source.instanceId || source.machineInstanceId || source.machineId || source.machine;
  return machineOwnerName(id, opts);
}

/**
 * Follow-up: the registry's `uniqueMachineLabels` options — the alias/malformed-id predicates
 * the label policy needs but `lib/machine-labels.js` must not read itself. They live HERE because this
 * module already owns the CTM binding, and requiring them lazily keeps this file (like its caller
 * `lib/machine-registry/parts/01-probe-agent.js`) out of a load-order cycle: `machine-identity-continuity`
 * and `instance-id-shape` are both leaves.
 *
 * `isProvenOld(row)` is true when the row's id looks like a member key, is not a well-formed instance id,
 * or has a proven successor (`canonicalMachineId(id) !== id`) — a superseded or malformed row is `old`,
 * never `primary`. NEVER throws: a require fault falls back to the identity `canonicalId` and a predicate
 * that answers `false`, and a predicate fault proves nothing.
 *
 * @returns {{canonicalId: (id: string) => string, isProvenOld: (row: object) => boolean}}
 */
function registryLabelOptions() {
  try {
    const { canonicalMachineId } = require('./machine-identity-continuity');
    const { looksLikeMemberKey, isWellFormedInstanceId } = require('./instance-id-shape');
    return {
      canonicalId: (id) => canonicalMachineId(id),
      isProvenOld: (row) => {
        const id = row ? row.instanceId : '';
        try {
          return looksLikeMemberKey(id) || !isWellFormedInstanceId(id) || canonicalMachineId(id) !== id;
        } catch {
          return false; // expected: a shape/alias fault proves nothing
        }
      },
    };
  } catch {
    return { canonicalId: (id) => id, isProvenOld: () => false }; // expected: an unwired leaf names no successor
  }
}

module.exports = {
  configure,
  ownerLabelledRows,
  machineOwnerName,
  ownerNameOf,
  registryLabelOptions,
  UNNAMED,
  ANOTHER,
  THIS,
  hostFromInstanceId,
};
