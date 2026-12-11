'use strict';
// THE ENVIRONMENT PREFLIGHT — measure the box's ephemeral-port headroom BEFORE the gate runs.
//
// The failure this fixes: an unrelated test process can exhaust this box's ephemeral
// ports and the verifier could not see it, because **port exhaustion has no single errno**. `man 7 ip`
// says so under BUGS — "The error used to diagnose exhaustion of the ephemeral port range differs
// across the various system calls (connect(2), bind(2), listen(2), sendto(2))" — so a starved red
// arrives as EADDRNOTAVAIL, EADDRINUSE OR ECONNREFUSED depending on the path taken. None of them
// matches `failure-identity.js`'s CEILING_KILL_RE, which matches a KILL MESSAGE, never a bind/connect
// failure. A red caused by a starved box was therefore classified as a CODE red: the verifier blamed
// the tip and held the fence.
//
// So the classification is NOT read from the failure text — a regex on the message cannot be the
// mechanism when there is no single message. It is MEASURED, once per verify, from the
// kernel's own socket table:
//
//   ephemeral  the kernel's ephemeral range, read from /proc/sys/net/ipv4/ip_local_port_range —
//              never hardcoded (the file holds two integers, `first last`; `total = last - first + 1`).
//   estab      the ESTABLISHED loopback sockets right now, from /proc/net/tcp + /proc/net/tcp6.
//   headroom   `total - estab`: how many ephemeral ports are left before a bind/connect can fail.
//   starved    `estab > total * LAND_PORT_STARVED_FRACTION` — the census hands to
//              `failure-identity.js`, which flags EVERY red the run named `loadAttributed`, so
//              `fenceDecision` answers `hold_load` instead of blaming the tip.
//
// A missing/unreadable /proc (a macOS host, a container without the mount) is NOT an error: it is
// `unavailable: true`, the census measured nothing, and the run proceeds exactly as before (`starved`
// false, never true-by-accident). This module never binds, connects or listens — it only reads.

const fs = require('node:fs');

const { intFlag } = require('../env-flags');
const queue = require('./queue');

// The kernel files, exactly as procfs spells them.
const EPHEMERAL_RANGE_PATH = '/proc/sys/net/ipv4/ip_local_port_range';
const TCP_PATH = '/proc/net/tcp';
const TCP6_PATH = '/proc/net/tcp6';

// The metrics-EVENT schema version (`queue.js`'s EVENT_CONTRACT — the same literal every event-row
// writer in lib/landing spells for itself: owner-merge.js, rewake-watch.js, fence.js).
const EVENT_CONTRACT = 2;

// The fraction of the ephemeral range that may be ESTABLISHED loopback sockets before the run is
// called starved. 0.5 is the value used here and it is the right order of magnitude for
// what this guards: the failure mode is a box whose transient Socket() churn has consumed the range, so
// by the time a run cannot bind it is at saturation, not at 10%. Half the range is the point where
// ordinary concurrent test traffic — a couple of dozen established loopback sockets — is two orders of
// magnitude clear of the line, while true exhaustion sits far above it. A flag rather than a constant (default-ON in source, read per call): the switch
// exists so an operator can raise or lower the line without a release, never so the classification can
// be switched off.
const STARVED_FRACTION_DEFAULT = 0.5;

// /proc/net/tcp{6} `st` column, hex, as the KERNEL prints it (include/net/tcp_states.h; the userspace
// mirror /usr/include/netinet/tcp.h spells the same enum `TCP_ESTABLISHED = 1` … `TCP_LISTEN = 10`).
// Only these two are read here: ESTABLISHED is what consumes a peer's ephemeral port, and LISTEN is
// named so the census can be read by a human without a second table.
const TCP_STATE_ESTABLISHED = '01';
const TCP_STATE_LISTEN = '0A';

/**
 * The starvation line, read per call. A value the parser cannot read as a fraction in (0, 1]
 * falls back to {@link STARVED_FRACTION_DEFAULT}: the cap is a safety net, so a value that would turn it
 * off (`0`, `''`, `abc`, a negative) is never honoured.
 * @returns {number}
 */
function starvedFraction() {
  return normalizeFraction(intFlag('LAND_PORT_STARVED_FRACTION', STARVED_FRACTION_DEFAULT));
}

// A positive fraction <= 1, or the default. Pure.
function normalizeFraction(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 1 ? parsed : STARVED_FRACTION_DEFAULT;
}

/**
 * The kernel's ephemeral-port range, read from the running host — never hardcoded.
 *
 * `/proc/sys/net/ipv4/ip_local_port_range` holds two integers, `first last` (the kernel default is
 * `32768 60999`); `total` is `last - first + 1`, the count of ports a `bind(NULL)`/`connect()` may
 * choose from.
 *
 * @param {{readFile?: Function|null}} [o] `readFile(path, encoding) -> string`, injectable so a test
 *   reads a fixture instead of the host (the same seam `fs.readFileSync` has).
 * @returns {{first: number, last: number, total: number}|null} `null` on a host with no procfs (macOS)
 *   or an unreadable/malformed file — an unavailable measurement, never an error.
 */
function readEphemeralRange({ readFile = null } = {}) {
  const read = readFile || fs.readFileSync;
  let text;
  try {
    text = String(read(EPHEMERAL_RANGE_PATH, 'utf8'));
  } catch {
    /* expected: a host with no procfs (macOS) or a container without the sysctl mount -- the census is
       `unavailable`, and the run proceeds exactly as it did before this module existed */
    return null;
  }
  const [first, last] = text.trim().split(/\s+/).map(Number);
  if (!Number.isInteger(first) || !Number.isInteger(last) || last < first) return null;
  return { first, last, total: last - first + 1 };
}

/**
 * Is this `/proc/net/tcp{6}` local-address column a LOOPBACK address? Pure.
 *
 * The kernel prints each 32-bit word of an address in host byte order as 8 hex digits (the v4 form is
 * the familiar `0100007F` for 127.0.0.1 — bytes reversed), which is why the tests below read the
 * byte-reversed field rather than an address string:
 *   v4  `xxxxxxxx` — the LOWEST-order byte (chars 6-7) is the FIRST octet, so 127.0.0.0/8 is `..7F`.
 *   v6  four 32-bit words. `::1` is `00000000000000000000000001000000`; a v4-mapped `::ffff:a.b.c.d`
 *       is `0000000000000000FFFF0000` + the v4 form of `a.b.c.d` (`4A0200C0` for 192.0.2.74 — an
 *       RFC 5737 documentation address, not a host on anyone's network; the byte order itself was
 *       confirmed against a real table).
 * @param {string} field the `local_address` column (`<hex address>:<hex port>`)
 * @param {'4'|'6'} family
 * @returns {boolean}
 */
function isLoopbackHex(field, family) {
  if (typeof field !== 'string') return false;
  const address = String(field.split(':')[0]).toUpperCase();
  if (family === '4') return /^[0-9A-F]{8}$/.test(address) && address.slice(6) === '7F';
  if (!/^[0-9A-F]{32}$/.test(address)) return false;
  if (address === '00000000000000000000000001000000') return true; // ::1
  return address.slice(0, 16) === '0000000000000000' // ::ffff:0:0/96 ...
    && address.slice(16, 24) === 'FFFF0000'
    && address.slice(30) === '7F'; // ... carrying 127.0.0.0/8
}

// One /proc/net/tcp{6} table's ESTABLISHED loopback rows. The header row and any short line fall out on
// the `st` test (`st` is not `01`), so no line-count assumption is made. Pure.
function establishedLoopbackRows(text, family) {
  if (typeof text !== 'string') return 0;
  let count = 0;
  for (const line of text.split('\n')) {
    const columns = line.trim().split(/\s+/);
    // sl local_address rem_address st ... — the state is column 3 and the local address column 1.
    if (columns.length < 4 || columns[3] !== TCP_STATE_ESTABLISHED) continue;
    if (isLoopbackHex(columns[1], family)) count += 1;
  }
  return count;
}

/**
 * ESTABLISHED loopback sockets in the two procfs tables (`/proc/net/tcp` + `/proc/net/tcp6`). Pure:
 * `null` for an unreadable table counts as zero rows, never as an error.
 * @param {string|null} tcp
 * @param {string|null} tcp6
 * @returns {number}
 */
function countEstablishedLoopback(tcp, tcp6) {
  return establishedLoopbackRows(tcp, '4') + establishedLoopbackRows(tcp6, '6');
}

// Reading one procfs file as text, or `null` when it cannot be read. Never throws (see `readEphemeralRange`).
function readTextOrNull(read, file) {
  try {
    return String(read(file, 'utf8'));
  } catch {
    /* expected: the same unreadable-procfs case `readEphemeralRange` degrades on -- zero rows are
       counted for the missing table, and the other table (if readable) still answers */
    return null;
  }
}

/**
 * The production probe: the real range and the real socket table. Injected everywhere else so
 * `portCensus` is testable without a socket table.
 * @param {{readFile?: Function|null}} [o]
 * @returns {{ephemeral: object|null, estab: number|null}}
 */
function defaultProbe({ readFile = null } = {}) {
  const read = readFile || fs.readFileSync;
  const tcp = readTextOrNull(read, TCP_PATH);
  const tcp6 = readTextOrNull(read, TCP6_PATH);
  if (tcp === null && tcp6 === null) return { ephemeral: null, estab: null };
  return { ephemeral: readEphemeralRange({ readFile: read }), estab: countEstablishedLoopback(tcp, tcp6) };
}

/**
 * Is the box starved of ephemeral ports? Pure. `starved` is true iff the ESTABLISHED loopback sockets
 * exceed `fraction` of the range — strictly greater, so the boundary itself is NOT starved.
 * @param {object|null} census a {@link portCensus} result
 * @param {number|null} [fraction] the line to compare against; `null` reads `LAND_PORT_STARVED_FRACTION`
 * @returns {boolean}
 */
function isStarved(census, fraction = null) {
  if (!census || census.unavailable) return false;
  const total = census.ephemeral && census.ephemeral.total;
  const estab = census.estab;
  if (!Number.isInteger(total) || total <= 0 || !Number.isFinite(estab)) return false;
  return estab > total * normalizeFraction(fraction === null || fraction === undefined ? starvedFraction() : fraction);
}

/**
 * One census of the box right now.
 *
 * @param {{probe?: Function|null, fraction?: number|null}} [o]
 *   `probe()` -> `{ephemeral: {first,last,total}|null, estab: number|null}` (default {@link defaultProbe});
 *   `fraction` overrides the starvation line for this census.
 * @returns {Promise<{ephemeral: {first:number,last:number,total:number}|null, estab: number|null,
 *                    headroom: number|null, starved: boolean, unavailable?: true}>}
 *   `unavailable: true` means the source could not be read — a probe that THREW, a missing
 *   /proc, or a malformed range. `starved` is then false: a measurement nobody made is never a
 *   starvation claim.
 */
async function portCensus({ probe = null, fraction = null } = {}) {
  const runProbe = typeof probe === 'function' ? probe : defaultProbe;
  let raw = null;
  try {
    raw = await runProbe();
  } catch {
    /* HANDLE: a probe that throws measured nothing. The census degrades to `unavailable` and
       the verify proceeds unchanged -- the preflight must never fail a run by itself */
    raw = null;
  }
  const ephemeral = raw && raw.ephemeral && Number.isInteger(raw.ephemeral.total) ? raw.ephemeral : null;
  const estab = raw && Number.isFinite(raw.estab) ? raw.estab : null;
  if (!ephemeral || ephemeral.total <= 0 || estab === null || estab < 0) {
    return { ephemeral: null, estab: null, headroom: null, starved: false, unavailable: true };
  }
  const census = { ephemeral, estab, headroom: ephemeral.total - estab, starved: false };
  census.starved = isStarved(census, fraction);
  return census;
}

// The `port_census` metrics row: ONE row per verify, its own event type, carrying exactly the
// census' four facts — `ephemeral.total`, `estab`, `headroom`, `starved` (plus the range's own bounds
// inside `ephemeral`, and `unavailable` when nothing could be measured). It is an EVENT row, appended
// through the queue's own appender exactly as `queue.recordVerifyMetric` is (same contract/event/at
// shape), and NOT a field bolted onto the `verify` row: a starved run and a code-red run are different
// rows so a reader can count either without knowing which release wrote them.
function recordPortCensus(root, census, { target = null, tip = null, jobId = null } = {}) {
  return queue.appendMetric(root, {
    contract: EVENT_CONTRACT,
    event: 'port_census',
    target,
    tip,
    jobId,
    ephemeral: census && census.ephemeral ? { ...census.ephemeral } : null,
    estab: census ? census.estab : null,
    headroom: census ? census.headroom : null,
    starved: Boolean(census && census.starved),
    ...(census && census.unavailable ? { unavailable: true } : {}),
    at: new Date().toISOString(),
  });
}

/**
 * The host (`runPortPreflight`): the environment preflight a verify runs BEFORE its gate.
 *
 * One census, one `port_census` row, and — when the box is starved — the run-level flag
 * (`job.portStarved`) `failure-identity.js` reads so every red this run names is `loadAttributed`
 * (`identitiesFromLog(logText, { portStarved })` → `fenceDecision` `hold_load`).
 *
 * NEVER throws: the census degrades to `unavailable`, the row is best-effort, and the caller's
 * verify proceeds unchanged. The returned census is the caller's to read; `null` never comes back.
 *
 * @param {string} root the queue root (the metrics file lives under it)
 * @param {{id?: string, target?: string, tip?: string, portStarved?: boolean}|null} [job] the run's own
 *   record; `portStarved` is SET on it when the box is starved (mutated, never replaced).
 * @param {{probe?: Function|null, fraction?: number|null}} [deps] test seam
 * @returns {Promise<object>} the census
 */
async function runPortPreflight(root, job = null, deps = {}) {
  const census = await portCensus({ probe: deps.probe, fraction: deps.fraction });
  const starved = census.starved === true;
  if (job && typeof job === 'object') job.portStarved = starved;
  try {
    recordPortCensus(root, census, {
      target: (job && job.target) || null,
      tip: (job && job.tip) || null,
      jobId: (job && job.id) || null,
    });
  } catch {
    /* expected: the `port_census` row is telemetry, never a verdict -- an unwritable metrics dir (a
       read-only checkout, a root removed under us, a full disk) degrades to "no row" and the verify
       proceeds unchanged, exactly as required. Nothing to rethrow, report or handle: the row is
       best-effort by design, and this catch is its full contract. */
  }
  return census;
}

module.exports = {
  EPHEMERAL_RANGE_PATH,
  TCP_PATH,
  TCP6_PATH,
  EVENT_CONTRACT,
  STARVED_FRACTION_DEFAULT,
  TCP_STATE_ESTABLISHED,
  TCP_STATE_LISTEN,
  starvedFraction,
  readEphemeralRange,
  isLoopbackHex,
  countEstablishedLoopback,
  defaultProbe,
  isStarved,
  portCensus,
  recordPortCensus,
  runPortPreflight,
};
