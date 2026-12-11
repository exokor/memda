//@provides: CTMMachineLabel
// The BROWSER copy of the
// one owner-label policy. A classic script (public/index.html and public/m/index.html load it before
// every other /js/core/*.js that names a machine), plus `module.exports` so a node test can require
// the same bytes — the parity test pins this file to packages/shared/machine-owner-label.js.
//
// What it is NOT: a re-implementation. The server computes the unique `ownerLabel` (with its
// `(old)` / `(2)` qualifier) and ships it on every row; the browser only READS a row's label in the
// ladder order and never invents one. That keeps one collision policy for the whole pool
// (a browser cannot see the other rows, so it must not decide who is "old").
//
// A name is never an id: every tier below is a name, and `hostFromInstanceId` yields a host (a
// name the box itself publishes) rather than the id. `fallback` is the caller's word.

var CTMMachineLabelUnnamed = 'Unnamed machine';
var CTMMachineLabelAnother = 'another machine';
var CTMMachineLabelThis = 'this machine';

// The Ed25519 SPKI DER prefix every CTM member key is base64-encoded with — the same constant
// packages/shared/machine-owner-label.js and lib/instance-id-shape.js carry.
var CTMMachineLabelSpkiPrefix = 'MCowBQYDK2VwAyEA';

function CTMMachineLabelText(value) {
  return value === null || value === undefined ? '' : String(value);
}

/** Is this string a machine id / member key rather than a name? (mirrors the shared module) */
function CTMMachineLabelLooksLikeMachineId(text) {
  var value = CTMMachineLabelText(text).trim();
  if (!value) return false;
  if (value.indexOf(CTMMachineLabelSpkiPrefix) === 0) return true;
  if (value.replace(/-/g, '+').replace(/_/g, '/').indexOf(CTMMachineLabelSpkiPrefix) === 0) return true;
  if (value.indexOf('+') >= 0 || value.indexOf('/') >= 0 || value.indexOf('=') >= 0) return true;
  return /^ctm-.+-\d+(?:-[0-9a-f]{6})?$/.test(value);
}

/** `<host>` from `ctm-<host>-<port>[-<6hex>]`, minus `.local`; '' for anything else. */
function CTMMachineLabelHostFromInstanceId(id) {
  var value = CTMMachineLabelText(id).trim();
  if (!value || value.indexOf('ctm-') !== 0) return ''; // a member key never starts `ctm-`
  var match = /^ctm-(.+)-(\d+)(?:-[0-9a-f]{6})?$/.exec(value);
  if (!match) return '';
  return match[1].replace(/\.local$/i, '').trim();
}

// An ABSENT fallback (`undefined`/`null`) takes the tier's own word; an explicit `''` is the
// caller's choice and is honoured — the same contract as the CTM binding's `opts.fallback`.
function CTMMachineLabelFallback(value) {
  return value === undefined || value === null ? CTMMachineLabelAnother : CTMMachineLabelText(value);
}

/** The read's own terminator: a row with no name ladder at all is the fixed `Unnamed machine`. */
function CTMMachineLabelUnnamedFallback(value) {
  return value === undefined || value === null ? CTMMachineLabelUnnamed : CTMMachineLabelText(value);
}

/**
 * The owner-facing name of one row or meta block, read in this order —
 * `ownerLabel` → `machineName`/`machine_name` → `baseDisplayName` → `displayName` → `hostname`
 * (minus `.local`) → the host parsed from `instanceId` → `fallback` (default `Unnamed machine`, the
 * terminator, exactly as the shared ladder ends).
 */
function CTMMachineLabelNameOf(rowOrMeta, fallback) {
  var row = rowOrMeta && typeof rowOrMeta === 'object' ? rowOrMeta : {};
  var candidates = [row.ownerLabel, row.machineName, row.machine_name, row.baseDisplayName, row.displayName];
  for (var i = 0; i < candidates.length; i += 1) {
    var name = CTMMachineLabelText(candidates[i]).trim();
    if (name) return name;
  }
  var host = CTMMachineLabelText(row.hostname).replace(/\.local$/i, '').trim();
  if (host) return host;
  var fromId = CTMMachineLabelHostFromInstanceId(row.instanceId);
  if (fromId) return fromId;
  return CTMMachineLabelUnnamedFallback(fallback);
}

/** The label of the machine whose `instanceId` is `id`, from a `machines` list, else
 *  `fallback` (default `another machine`, the word for a peer this browser holds no row for). */
function CTMMachineLabelNameForId(id, machines, fallback) {
  var wanted = CTMMachineLabelText(id).trim();
  if (!wanted) return CTMMachineLabelFallback(fallback);
  var list = Array.isArray(machines) ? machines : [];
  for (var i = 0; i < list.length; i += 1) {
    var row = list[i];
    if (row && CTMMachineLabelText(row.instanceId).trim() === wanted) {
      return CTMMachineLabelNameOf(row, fallback);
    }
  }
  return CTMMachineLabelFallback(fallback);
}

var CTMMachineLabel = {
  nameOf: CTMMachineLabelNameOf,
  nameForId: CTMMachineLabelNameForId,
  hostFromInstanceId: CTMMachineLabelHostFromInstanceId,
  looksLikeMachineId: CTMMachineLabelLooksLikeMachineId,
  UNNAMED: CTMMachineLabelUnnamed,
  ANOTHER: CTMMachineLabelAnother,
  THIS: CTMMachineLabelThis,
};

if (typeof window !== 'undefined') window.CTMMachineLabel = CTMMachineLabel;
if (typeof module !== 'undefined' && module.exports) module.exports = CTMMachineLabel;
