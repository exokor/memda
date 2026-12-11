'use strict';

// Shared server-boot fixture: boots the real server.js
// once per file on a scheduler-leased port, instead of every e2e/integration
// file hand-rolling its own spawn + Math.random() port + poll loop (a random port is forbidden:
// it collides under concurrent test-file execution).
const { spawn } = require('node:child_process');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { waitFor, hangGuardMsFor } = require('../../../../tools/wait-for');
const slotDelegation = require('../../../../tools/test-slot-delegation');
const { providerCredentialEnvKeys } = require('../../../../tools/lib-test-env');
// Explicit live-data check in addition to the preload.
const { assertNotLiveData } = require('@memda/shared/live-data-guard');

// Ambient SESSION credentials a CTM agent shell exports: this session's live sync-peer bearer and its
// runtime tokens. A bare `node --test` from such a shell would hand them to every fixture server and
// CLI child -- a real secret reaching a test process, and a credential the fixture never configured
// (an ambient peer token makes a fixture box reject the request it never expected). The
// canonical runners' hermetic env already drops CTM_SYNC_PEER_TOKEN (tools/lib-test-env.js); this is
// the same rule for the fixture itself, so a bare run behaves like the gate. A caller that needs one
// passes it explicitly in `env`.
const SESSION_CREDENTIAL_ENV_KEYS = Object.freeze(['CTM_SYNC_PEER_TOKEN', 'CTM_TOKEN', 'MEMDA_CTM_TOKEN', 'MEMDA_API_TOKEN', 'CLAUDE_CODE_MESSAGING_TOKEN']);
// Settings a developer's own Claude Code session exports that change what a booted CTM SPAWNS: the
// agent-bundle spawn APPENDS a pre-existing CLAUDE_CODE_PLUGIN_DIRS (lib/agent-bundle/spawn.js), so a
// suite run from inside such a session appends `<tree>/plugins:<the session's dirs>` and the
// spawn-shape checks then disagree there only. A test that needs one passes it in its own `env`.
const SESSION_AMBIENT_ENV_KEYS = Object.freeze(['CLAUDE_CODE_PLUGIN_DIRS']);
const { testFetch } = require('../../../../tools/test-http');

const ROOT = path.join(__dirname, '..', '..');
const SERVER_JS_PATH = path.join(ROOT, 'server.js');

// ---------------------------------------------------------------------------
// Every fixture server asserts at teardown that the request-zone guard tuples ITS child recorded are
// a SUBSET of tests/request-zone-baseline.json. A tuple the baseline does not name is a route that
// read the main DB on the request path, so the owning file fails with the tuple and its stack
// instead of shipping it. The baseline is seeded from a real collect pass and ratcheted down; it is
// generated, never hand-written to make a test pass.
// ---------------------------------------------------------------------------

// The default baseline: repo-relative, so a failure message names a path a reader can open.
const REQUEST_ZONE_BASELINE_DEFAULT = path.join(ROOT, 'tests', 'request-zone-baseline.json');

// Files allowed to boot a fixture with `requestGuardAssert: false`. The opt-out scanner test scans
// `tests*/**/*.test.js` for the literal `requestGuardAssert: false` and fails any file not listed
// here, so this list must hold ONLY files that really pass the flag.
//
// The proof does NOT belong here: it boots the assertion ON to observe the rejection, then
// boots again with `requestGuardBaseline: [thatTuple]` to observe the resolution, and never opts out.
// tests-integration/main-db-census.test.js uses no fixture server at all, so it is not listed.
const REQUEST_GUARD_ASSERT_OPT_OUT = Object.freeze([]);

// Bounded snapshot fetch ("dispose()"): a live child that stops answering must never pin
// a teardown, and an unbounded fetch would bypass the SIGKILL backstop below it.
const REQUEST_GUARD_FETCH_TIMEOUT_MS = 5000;

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
// The request-zone fixture mints base-36 ids (`request-zone-<ts36>`), which a digits/hex/UUID rule
// alone misses ("request-zone-m1abc2"). Normalize the whole token.
const REQUEST_ZONE_ID_RE = /request-zone-[0-9a-z]+/gi;
// An opaque hex id (16+ hex digits). NOT `\b`: `_` is a word character, so `grp_d29586b09e77ffe0`
// has no word boundary between `grp_` and the hex, and every run-generated session-group id
// (`POST /api/session-groups/grp_<16hex>/members`) normalized to itself -- a fresh call-site key per
// run, which no fixed baseline could ever name. Lookarounds on `[0-9a-z]` treat BOTH `_` and `-` as
// the separator the id mints with, while still refusing to carve a hex run out of the middle of a
// longer alphanumeric token (`x0a1b2c3d4e5f6789` stays whole).
const HEX_RUN_RE = /(?<![0-9a-z])[0-9a-f]{16,}(?![0-9a-z])/gi;
const DIGIT_RUN_RE = /\d{4,}/g;

function _normalizeGuardValue(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(UUID_RE, ':id')
    .replace(REQUEST_ZONE_ID_RE, ':id')
    .replace(HEX_RUN_RE, ':id')
    .replace(DIGIT_RUN_RE, ':id');
}

/**
 * The ONE normalization both baseline GENERATION and teardown COMPARISON use. A pure
 * function: the same input always yields the same record, so an unnormalized dynamic path/id
 * surfaces as a mismatch before it lands rather than being papered over twice.
 *
 * @param {{method?:string, pathname?:string, op?:string, sql?:string}} tuple
 * @returns {{method:string, pathname:string, op:string, sql:string}}
 */
function normalizeGuardTuple(tuple = {}) {
  return {
    method: _normalizeGuardValue(tuple.method),
    pathname: _normalizeGuardValue(tuple.pathname),
    op: _normalizeGuardValue(tuple.op),
    sql: _normalizeGuardValue(tuple.sql),
  };
}

/** Stable identity of a (normalized) guard tuple. NUL-joined so no field can collide with another. */
function guardTupleKey(tuple) {
  const n = normalizeGuardTuple(tuple);
  return `${n.method}\0${n.pathname}\0${n.op}\0${n.sql}`;
}

/**
 * Load + flatten a baseline: an array of rows, or a path to a JSON file holding one. Missing,
 * unparseable and non-array inputs FAIL LOUD (edge contracts); `[]` is a valid
 * "no known violations" baseline.
 *
 * @param {Array|string} [baseline] rows, or a path; omitted -> tests/request-zone-baseline.json
 * @returns {Array<object>} the rows, each with its normalized `method/pathname/op/sql` overlaid
 */
function loadRequestZoneBaseline(baseline) {
  let rows;
  if (Array.isArray(baseline)) {
    rows = baseline;
  } else {
    const file = typeof baseline === 'string' && baseline ? baseline : REQUEST_ZONE_BASELINE_DEFAULT;
    if (!fs.existsSync(file)) {
      throw new Error(`request-zone baseline file is missing: ${file} -- it must exist (an empty array is a valid "no known violations" baseline)`);
    }
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      throw new Error(`request-zone baseline is not valid JSON: ${file}: ${(error && error.message) || error}`);
    }
    if (!Array.isArray(parsed)) {
      throw new Error(`request-zone baseline must be a JSON array of rows: ${file}`);
    }
    rows = parsed;
  }
  return rows.map((row) => ({ ...row, ...normalizeGuardTuple(row) }));
}

// 'assert' (default) | 'collect' | 'off'. The collect knobs are driven through the runner env, so
// they must be spelled `CTM_TEST_*` to survive tools/test-fixture.js#explicitBaseEnv (:49-63).
//
// PURE resolver: no side effects and no throw, so a unit case can exercise the collect-without-
// output-file refusal without booting a server. `source` names WHAT turned a non-assert mode on;
// `error` is set when the resolved mode is unusable (collect with no output file) rather than silently
// degrading to a no-op.
function resolveRequestGuardAssertMode({ env = process.env, explicit } = {}) {
  const raw = String(env.CTM_TEST_REQUEST_GUARD_ASSERT || '').trim().toLowerCase();
  let mode = 'assert';
  let source = null;
  if (raw === 'collect') { mode = 'collect'; source = 'CTM_TEST_REQUEST_GUARD_ASSERT=collect'; }
  else if (raw === 'off' || raw === '0' || raw === 'false') { mode = 'off'; source = `CTM_TEST_REQUEST_GUARD_ASSERT=${raw}`; }
  else if (explicit === false) { mode = 'off'; source = 'requestGuardAssert: false'; }
  const outFile = String(env.CTM_TEST_REQUEST_GUARD_BASELINE_OUT || '').trim();
  const error = mode === 'collect' && !outFile
    ? 'request-zone collect mode needs CTM_TEST_REQUEST_GUARD_BASELINE_OUT=<file>; refusing to run with the teardown assertion silently off'
    : null;
  return { mode, source, outFile, error };
}

// One stderr line per distinct non-assert mode per process: a developer who exported
// CTM_TEST_REQUEST_GUARD_ASSERT, or a caller that passed requestGuardAssert:false, must SEE that the
// whole process is not enforcing the baseline -- not discover it from a skipped test.
const GUARD_MODE_WARNED = new Set();
function _requestGuardAssertMode(explicit) {
  const resolved = resolveRequestGuardAssertMode({ explicit });
  if (resolved.mode !== 'assert' && !GUARD_MODE_WARNED.has(resolved.mode)) {
    GUARD_MODE_WARNED.add(resolved.mode);
    console.error(
      `[server-fixture] request-zone teardown assertion mode=${resolved.mode} (set by ${resolved.source}) `
      + '-- the request-zone guard is NOT enforcing the baseline in this process',
    );
  }
  return resolved.mode;
}

// Public: the collect pass (`CTM_TEST_REQUEST_GUARD_ASSERT=collect`) runs the WHOLE
// consumer set, and a test that deliberately asserts the rejection cannot also be run under
// it -- its `assert.rejects(dispose())` is exactly what collect mode turns off. Such a test asks this
// for the mode and skips itself, rather than failing a collection run for being a collection run.
const requestGuardAssertMode = _requestGuardAssertMode;

// The consumer test file, for the collect pass's per-file coverage report. Walks the stack past the
// fixture helpers (this file and tests/helpers/request-zone-server.js) so the recorded file is the
// one a reader would edit, not the shared boot code.
function _callerTestFile() {
  const raw = new Error().stack || '';
  const helpersDir = path.join(ROOT, 'tests', 'helpers') + path.sep;
  for (const line of raw.split('\n').slice(1)) {
    const trimmed = line.trim();
    const m = /\(?((?:[A-Za-z]:)?[^\s()]+):\d+:\d+\)?$/.exec(trimmed);
    if (!m) continue;
    const file = m[1];
    if (file.startsWith('node:') || file === __filename) continue;
    if (file.startsWith(helpersDir)) continue;
    return path.relative(ROOT, file) || file;
  }
  return '(unknown)';
}

function _formatGuardViolations(extra) {
  return extra.map((tuple) => {
    const stack = Array.isArray(tuple.stack) && tuple.stack.length
      ? `\n    ${tuple.stack.slice(0, 8).join('\n    ')}`
      : '';
    return `  ${tuple.method} ${tuple.pathname} op=${tuple.op} sql="${tuple.sql}" count=${tuple.count}${stack}`;
  }).join('\n');
}

// Ports already handed out by this process, so a file that boots more than one
// server (rare, but startServer() doesn't forbid it) doesn't hand out the same
// CTM_TEST_RESERVED_PORTS entry twice.
const _usedPorts = new Set();

function _reservedPorts(env = process.env) {
  return String(env.CTM_TEST_RESERVED_PORTS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 0);
}

// NEVER Math.random() (random ports collide under concurrent
// test-file execution). Prefer a port the scheduler already leased to this test
// file via CTM_TEST_RESERVED_PORTS; fall back to a real ephemeral port from the
// OS (net.createServer().listen(0)) only when no leased port is available (e.g.
// this fixture invoked directly, outside the scheduler).
//
// pickPort()/pickPortNumber() (mirroring Memda's
// tests/helpers/reserved-ports.js exactly) are the exported form of the same
// lease-first logic, for probe-site rewrites elsewhere in tests/ that need a
// port but aren't going through startServer(). `pickPort()` returns
// `{ port, server }` -- `server` is `null` when the port came from a lease
// (nothing bound, nothing to close); when non-null it is ALREADY LISTENING on
// `port` and the caller must hand it to a child / close it immediately before
// its own bind, never leave it idle (that idle gap is exactly the TOCTOU
// this pair exists to avoid). `pickPortNumber()` is the bare-number
// convenience wrapper (lease first, bind-then-immediately-close only as a
// last resort) for callers that need the number before anything can bind it
// (e.g. a child's command line/env).
// ---------------------------------------------------------------------------
// The ephemeral probe fallback must never hand one port to two children.
//
// `listen(0)`-then-close only proves a number was free a moment ago: between the close
// and the caller's (often much later) bind the port is owned by nobody, and the OS may
// hand it to any other binder on the host -- including a sibling test process's own
// `listen(0)` probe. Under concurrency two children can be handed the SAME number.
// The deterministic form of the same defect: `pickPortNumber()` returns
// P, a sibling binds P first, the intended binder's bind fails EADDRINUSE.
//
// The gate never reaches the fallback (the broker leases CTM_TEST_RESERVED_PORTS / a
// slot block), so this is reached only by a bare `node --test`, a dev script, or an
// unleased caller -- but it is fixed HERE rather than at each caller, so no future caller
// can reintroduce it. The fallback draws its number from a private fixture block BELOW
// the kernel's ephemeral range (`ip_local_port_range` is 32768-60999 on Linux, 49152- on
// macOS), and records every hand-out in a host-wide allocation file under os.tmpdir()
// behind an advisory lock, so two fixture processes can never be handed the same number
// and the OS can never hand the same number to an unrelated ephemeral bind.
// ---------------------------------------------------------------------------
const FIXTURE_FALLBACK_PORT_BASE = 31000;
// 31000..32399: below 32768 (Linux ephemeral start) and 49152 (macOS), and disjoint from
// the test-slot broker's own block (30000..30999, tools/test-slot-broker/init/03.js).
const FIXTURE_FALLBACK_PORT_SPAN = 1400;

// Host-wide allocation record + lock, under os.tmpdir() (the sanctioned location). A run's
// test processes share one TMPDIR, so every file that probes the fallback in the same run
// excludes every other; two SEPARATE sessions with different TMPDIRs degrade to the pre-fix
// behaviour for each other only (the kernel still never hands 31000..32399 to a `listen(0)`).
function _fallbackAllocPath(kind) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'u';
  return path.join(os.tmpdir(), `ctm-fixture-ports.${uid}.${kind}`);
}

function _sleepMs(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function _fallbackPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (err) { return Boolean(err) && err.code === 'EPERM'; } // EPERM: alive, owned by another user
}

// Read the host-wide allocation record, dropping every entry whose owner process is gone
// (a crashed test process must not hold a port forever), and ignoring anything outside our
// own block or malformed.
function _readFallbackAlloc() {
  let raw;
  try { raw = fs.readFileSync(_fallbackAllocPath('json'), 'utf8'); } catch { return new Map(); } // HANDLE: no record yet -> nothing is held
  let obj = null;
  try { obj = JSON.parse(raw); } catch { obj = null; } // HANDLE: a torn/garbage record is treated as empty; the bind check below still protects us
  const held = new Map();
  if (obj && typeof obj === 'object') {
    for (const [key, value] of Object.entries(obj)) {
      const port = Number(key);
      if (!Number.isInteger(port)) continue;
      if (port < FIXTURE_FALLBACK_PORT_BASE || port >= FIXTURE_FALLBACK_PORT_BASE + FIXTURE_FALLBACK_PORT_SPAN) continue;
      if (_fallbackPidAlive(Number(value))) held.set(port, Number(value));
    }
  }
  return held;
}

function _writeFallbackAlloc(held) {
  try {
    fs.writeFileSync(_fallbackAllocPath('json'), JSON.stringify(Object.fromEntries(held)));
  } catch {
    // HANDLE: losing the record only degrades OTHER processes to the pre-fix probe
    // behaviour for this number; our own _usedPorts still prevents a re-hand-out here.
  }
}

// Steal a lock only when its owner is provably gone (a readable, non-empty pid that is
// dead) or when it is older than any sane critical section. An empty/partial content is the
// create-before-write window of a LIVE holder, NOT a dead one -- treating it as stealable
// let two processes into the critical section at once and re-created the very duplicate the
// fix exists to remove (two children both allocated the same port).
const FIXTURE_ALLOC_LOCK_STALE_MS = 5000;
function _stealStaleFallbackLock() {
  let raw = null;
  try { raw = fs.readFileSync(_fallbackAllocPath('lock'), 'utf8'); } catch { return true; } // HANDLE: the lock vanished -> caller retries and re-creates it
  const trimmed = String(raw).trim();
  const holder = Number(trimmed);
  if (trimmed !== '' && Number.isInteger(holder) && holder > 0 && !_fallbackPidAlive(holder)) {
    try { fs.unlinkSync(_fallbackAllocPath('lock')); return true; } catch { return false; } // HANDLE: another waiter stole it first
  }
  let st;
  try { st = fs.statSync(_fallbackAllocPath('lock')); } catch { return true; } // HANDLE: the lock vanished -> caller retries
  if (Date.now() - st.mtimeMs < FIXTURE_ALLOC_LOCK_STALE_MS) return false; // a live, fresh holder: wait, do not steal
  try { fs.unlinkSync(_fallbackAllocPath('lock')); return true; } catch { return false; } // HANDLE: another waiter stole it first
}

// Serialise fallback allocation across processes with an O_EXCL lock file. Waiting is
// bounded: past the deadline the caller degrades to `onUnavailable` -- never to an unlocked
// read-modify-write of the shared record (which would clobber a sibling's entries).
async function _withFallbackAllocLock(fn, onUnavailable) {
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      const fd = fs.openSync(_fallbackAllocPath('lock'), 'wx');
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      break;
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      if (_stealStaleFallbackLock()) continue;
      if (Date.now() > deadline) return onUnavailable();
      await _sleepMs(15);
    }
  }
  try {
    return await fn();
  } finally {
    try { fs.unlinkSync(_fallbackAllocPath('lock')); } catch { /* HANDLE: already released or stolen */ }
  }
}

// Bind `port` on loopback, resolving the listening server or null when the port is taken.
function _tryBindLoopback(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(null));
    probe.listen(port, '127.0.0.1', () => resolve(probe));
  });
}

// The pre-fix behaviour, used only when the allocation lock cannot be had within its
// deadline (a wedged holder): an OS ephemeral probe. Degrading to this is never worse than
// the code before this fix, and it must not touch the shared record.
async function _ephemeralFallbackProbe() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      _usedPorts.add(port);
      resolve({ port, server: probe });
    });
  });
}

// Allocate the next free number in the fixture block: recorded as held (so a sibling
// process skips it) AND actually bound, so a port some non-fixture process holds is
// skipped rather than handed out. Returns the still-listening probe, exactly like the old
// fallback, so pickPort() callers that adopt the socket are unaffected.
async function _allocateFallbackPort() {
  return _withFallbackAllocLock(async () => {
    const held = _readFallbackAlloc();
    for (let i = 0; i < FIXTURE_FALLBACK_PORT_SPAN; i += 1) {
      const port = FIXTURE_FALLBACK_PORT_BASE + i;
      if (held.has(port) || _usedPorts.has(port)) continue;
      const probe = await _tryBindLoopback(port);
      if (!probe) continue;
      held.set(port, process.pid);
      _usedPorts.add(port);
      _writeFallbackAlloc(held);
      return { port, server: probe };
    }
    throw new Error(`pickPort: no free port remains in the fixture fallback block (${FIXTURE_FALLBACK_PORT_BASE}-${FIXTURE_FALLBACK_PORT_BASE + FIXTURE_FALLBACK_PORT_SPAN - 1})`);
  }, _ephemeralFallbackProbe);
}

// A single LEASED port from this file's OWN slot block, once CTM_TEST_RESERVED_PORTS is spent.
// `{ port, server: null }` -- nothing is bound when the port is handed out, so startServer()'s
// auto-retry (startServer's `_pickPort()` per attempt) takes the NEXT block port for free. A file
// whose reservation covers no ports (pure / filesystem / sqlite-writer) has no block of its own, so
// this returns null and the caller keeps the pre-existing host-locked allocator -- see
// _reservationIncludesPorts() for why drawing from such a reservation would bind a foreign block.
//
// A reservation that IS present and port-bearing but unusable (malformed / stale / foreign) throws,
// exactly as pickAdjacentPorts() refuses -- the block was leased to this file, and guessing a port
// instead is how a hermetic file binds a number the broker gave to somebody else.
//
// A block is the file's by LEASE, which is not a claim on the wire: a number inside it can still be
// held by a process the broker cannot see -- an orphaned server whose own test process died (a
// past verify red: servers left listening inside the block the broker leased to a file, so two of
// that file's own binds died EADDRINUSE), a hand-rolled binder, or a sibling host. Handing such a number out is
// the defect, so every candidate is bind-probed first and a candidate a live process holds is stepped
// over -- the same rule _allocateFallbackPort() already applies to the 31000 block ("a port some
// non-fixture process holds is skipped rather than handed out"). The probe is closed before the port
// is returned, keeping this function's contract (`server: null`): the caller binds the number itself a
// moment later, and a holder that is gone by then is not a false skip.
//
// `tryBind` is the probe seam: the real primitive binds loopback and resolves the listening server (or
// null when the port is taken); a unit test injects one so no real port is ever bound there.
async function _pickSlotBlockPort({ env = process.env, delegation = slotDelegation, usedPorts = _usedPorts, pid = process.pid, tryBind = _tryBindLoopback } = {}) {
  if (!env.CTM_TEST_SLOT_RESERVATION) return null; // no reservation at all (bare `node --test`, a dev script) -> caller falls back
  const { descriptor, validated } = _validatedReservation('pickPort', { env, delegation, pid });
  if (!_reservationIncludesPorts(descriptor)) return null; // a port-less reservation owns no port block
  const excluded = new Set(descriptor.excludedPorts || []);
  for (const item of validated.available) {
    const { start, end } = delegation.portsForSlot(item.slot);
    for (let port = start; port <= end; port += 1) {
      if (excluded.has(port)) continue;
      if (usedPorts.has(port)) continue;
      if (PRIMARY_PORTS.has(port)) continue;
      const probe = await tryBind(port);
      if (!probe) {
        // A live process holds this number: record the skip so a later pick in this process neither
        // hands it out nor probes it again, and take the next candidate.
        usedPorts.add(port);
        continue;
      }
      await new Promise((resolve) => { probe.close(() => resolve()); });
      usedPorts.add(port);
      return { port, server: null };
    }
  }
  throw new Error('pickPort: no free port remains inside this file\'s reserved slot blocks');
}

// Order: this file's CTM_TEST_RESERVED_PORTS lease, then the rest of its own CTM_TEST_SLOT_RESERVATION
// block (broker block 30000..30959), then -- only with NO usable reservation -- the host-locked
// 31000-block allocator. The middle tier is what a file that boots MANY servers (machine-pool-pairing
// boots eight, plus restarts) needs: the reserved list holds one port, and before this the 2nd..Nth
// ports fell to the 31000 allocator, whose cross-file exclusion is broken by the runner's per-file
// TMPDIR -- two concurrent files walked the same numbers and one child died EADDRINUSE. The block is
// the file's by exclusive lease, so it is collision-free across concurrent files -- and each block
// port is bind-probed before hand-out, so a number some OTHER (non-broker) process holds is stepped
// over rather than handed to a caller whose bind would die EADDRINUSE.
async function pickPort(deps = {}) {
  const { env = process.env, delegation = slotDelegation, usedPorts = _usedPorts, pid = process.pid, allocateFallback = _allocateFallbackPort, tryBind = _tryBindLoopback } = deps;
  for (const port of _reservedPorts(env)) {
    if (!usedPorts.has(port)) {
      usedPorts.add(port);
      return { port, server: null };
    }
  }
  // A present-but-unusable port-bearing reservation throws here (pickAdjacentPorts' own rule); a
  // missing or port-less reservation returns null and falls through to the allocator below.
  const leased = await _pickSlotBlockPort({ env, delegation, usedPorts, pid, tryBind });
  return leased || allocateFallback();
}

async function pickPortNumber(deps) {
  const { port, server } = await pickPort(deps);
  if (server) await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  return port;
}

// A fixture CHILD must never DIAL a reserved primary port. TWO defaults hand it one anyway --
// MEMDA_PORT falls back to 3457 (lib/memda-client.js getPort -> lib/memda-port.js agentPortFor) and
// MEMDA_MCP_GATEWAY_PORT falls back to 3458 (server/parts/49-mcp-gateway.js _mcpGatewayPort). Neither
// subsystem is booted by the fixture, and MEMDA_DISABLED does not stop CTM's Memda reads
// (server/parts/02-get-memda.js only re-maps the error), so a child left unset dials the reserved
// primary ports on every model-facts/pricing refresh and every services-status poll until
// packages/shared/network/external-network-guard.js refuses it (its PRIMARY_PORTS = {3456,3457,3458}), leaving
// the `[net-guard] blocked-primary-port ... ctx=ctm-tests` line a strict run reports.
//
// Give the child a FIXED dead port instead -- TCP port 1 on loopback. Nothing unprivileged
// listens there, so every Memda / MCP-gateway read the child makes fails at once with ECONNREFUSED
// (connecting to 127.0.0.1:1 is refused immediately; the model-proxy tests already dial it); 1 is
// outside the network guard's PRIMARY_PORTS = {3456,3457,3458}; and, crucially, it draws NOTHING from
// the lease or CTM_TEST_RESERVED_PORTS. An earlier fix drew the dead ports from the child's OWN lease through
// `pickPortNumber`, which both recorded them in `usedPorts` and CONSUMED reserved-pool entries: a file
// that reserved exactly TWO ports (its CTM_PORT and one auto-retry) had the second eaten by a dead-port
// pick, so startServer()'s retry bound a port outside its own reservation. It is also unsafe in
// general -- a dead port taken from the lease can be the very port the child or a sibling later binds.
// A caller that names its own value keeps it verbatim (tests/helpers/request-zone-server.js,
// tests-integration/db-owner-close-process-exit.test.js and
// tests-integration/runtime-goal-token-process-smoke.test.js pass their own MEMDA_PORT and must be
// unchanged).
const CHILD_DEAD_PORT = 1;

// The child env vars that default to a reserved primary port and so must be re-pointed at the fixed
// dead port (CHILD_DEAD_PORT above). Kept as one list so a future primary-port default is added in one place.
const CHILD_DEAD_PORT_KEYS = Object.freeze(['MEMDA_PORT', 'MEMDA_MCP_GATEWAY_PORT']);

// The child-env entries for CHILD_DEAD_PORT_KEYS: the caller's own value verbatim, else the fixed
// CHILD_DEAD_PORT. Pure -- it binds nothing and draws nothing from the lease / reserved pool.
function childDeadPortEnv(callerEnv = {}) {
  const out = {};
  for (const key of CHILD_DEAD_PORT_KEYS) {
    out[key] = callerEnv[key] !== undefined ? callerEnv[key] : CHILD_DEAD_PORT;
  }
  return out;
}

// The ports that must never be handed to a fixture: the user's live primary pair.
const PRIMARY_PORTS = new Set([3456, 3457]);

// Resolve AND validate this process's CTM_TEST_SLOT_RESERVATION into a trusted descriptor. This is
// the ONE validation path both pickAdjacentPorts() (the native mTLS port PAIR) and pickPort() (a
// single leased port, once CTM_TEST_RESERVED_PORTS is spent) draw from, so the two can never
// disagree about what "this file's reservation" means. `label` prefixes every refusal with the
// caller's own name. Throws on a missing / malformed / stale / foreign reservation -- each caller
// decides what a refusal means for it (see pickPort() and pickAdjacentPorts()).
function _validatedReservation(label, { env = process.env, delegation = slotDelegation, pid = process.pid } = {}) {
  const raw = env.CTM_TEST_SLOT_RESERVATION;
  if (!raw) {
    throw new Error(`${label}: no CTM_TEST_SLOT_RESERVATION in this process -- run the file through bin/run-test-suite.js (or tools/with-test-slots.js) so the native port pair is leased, never guessed`);
  }
  let descriptor;
  try {
    descriptor = delegation.decodeDescriptor(raw);
  } catch {
    throw new Error(`${label}: CTM_TEST_SLOT_RESERVATION is not a valid delegation descriptor`);
  }
  if (!descriptor) throw new Error(`${label}: CTM_TEST_SLOT_RESERVATION is empty`);
  let validated;
  try {
    // Re-validates the nonce/owner chain against the CURRENT filesystem and process table, so a
    // reservation that has been released or reassigned since it was exported is refused rather than
    // used to justify two extra binds.
    validated = delegation.validateDescriptor(descriptor);
  } catch (err) {
    throw new Error(`${label}: the current slot reservation is not valid: ${(err && err.message) || 'invalid descriptor'}`);
  }
  if (!delegation.isDescendantOf(pid, validated.issuer.pid)) {
    throw new Error(`${label}: this process is not a descendant of the reservation issuer`);
  }
  return { descriptor, validated };
}

// Does this reservation actually own PORT BLOCKS, or only CPU-slot directory indexes? A port-bearing
// file (local-server / fixed-port) leases numeric slots whose 64-port blocks the broker registered to
// it, so `portsForSlot(slot)` names ports THIS file truly owns. A port-LESS file (pure / filesystem /
// sqlite-writer) leases slots that are directory indexes only -- `portsForSlot(slot)` there would name
// a block belonging to some OTHER concurrent file, so its ports must never be drawn. The scheduler
// stamps this flag into the descriptor from the same classifier that set the file's portCount
// (tools/test-slot-delegation/parts/03-acquire-exact.js#descriptorFromGrant), so it is the descriptor's
// own statement of what it covers.
function _reservationIncludesPorts(descriptor) {
  const coverage = descriptor && descriptor.reservationCoverage;
  return Boolean(coverage && coverage.ports === true);
}

/**
 * ("Tests reserve the pair atomically"): lease TWO ADJACENT ports for a
 * native mTLS fixture — the proxy's HTTP port and the TLS listener at exactly that port + 1.
 *
 * Why this cannot be `pickPortNumber()` plus one: the native port is derived, not chosen, so a pair
 * taken from two independent leases would put the listener outside the block this test file actually
 * owns — an unleased bind that the broker cannot see and that another concurrent file could already be
 * using. The pair therefore comes from the SAME validated reservation, inside one physical slot's port
 * block, and BOTH numbers are recorded as used so nothing later in this process can hand either out
 * again. No probe-and-close, no `+1` outside the owned block, no random fallback.
 *
 * A missing, malformed or stale reservation is a FIXTURE FAILURE. Guessing a port here is exactly how
 * a hermetic test ends up binding a number the broker gave to somebody else.
 *
 * The seam parameters exist so the negative controls (missing / malformed / stale / non-descendant /
 * exhausted reservation) can be exercised against THIS function instead of a copy of it, with no real probe
 * and no guess: a test injects `env`, a mocked `delegation`, its own `usedPorts` set and its own pid.
 *
 * @param {{env?:object, delegation?:object, usedPorts?:Set<number>, pid?:number}} [deps]
 * @returns {{port:number, nativePort:number}}
 * @throws {Error} when there is no valid current reservation or no adjacent free pair inside it
 */
function pickAdjacentPorts({ env = process.env, delegation = slotDelegation, usedPorts = _usedPorts, pid = process.pid } = {}) {
  const { descriptor, validated } = _validatedReservation('pickAdjacentPorts', { env, delegation, pid });
  // A reservation that covers NO port block (pure / filesystem / sqlite-writer, or any CPU-only
  // admission that never asked for ports -- tools/test-browser-selection.js admits render shards with
  // cpuSlots/memoryBytes only) leases slot DIRECTORY indexes, not ports: its slots' 64-port blocks
  // were never claimed in the host port-block registry and belong to some OTHER concurrent file.
  // `validated.available` names those slots anyway, so without this guard the pair comes out of a
  // foreign block and the file that really owns it then binds into EADDRINUSE. This is the same rule
  // _pickSlotBlockPort() already applies (see _reservationIncludesPorts); a caller that cannot get a
  // pair here keeps its own fallback -- tests/rendering/helpers/dev-server.js#defaultLeasePair catches
  // this and reserves a listen(0) pair instead, exactly as it does with no reservation at all.
  if (!_reservationIncludesPorts(descriptor)) {
    throw new Error('pickAdjacentPorts: this reservation covers no port block (ports:false) -- a native pair drawn from it would bind ports the broker leased to another file; run the file so its lease bears ports (local-server / fixed-port / browser)');
  }
  const excluded = new Set(descriptor.excludedPorts || []);
  for (const item of validated.available) {
    const { start, end } = delegation.portsForSlot(item.slot);
    // `end` is inclusive; the pair must fit entirely inside this block.
    for (let port = start; port + 1 <= end; port += 1) {
      const nativePort = port + 1;
      if (excluded.has(port) || excluded.has(nativePort)) continue;
      if (usedPorts.has(port) || usedPorts.has(nativePort)) continue;
      if (PRIMARY_PORTS.has(port) || PRIMARY_PORTS.has(nativePort)) continue;
      usedPorts.add(port);
      usedPorts.add(nativePort);
      return { port, nativePort };
    }
  }
  throw new Error('pickAdjacentPorts: no adjacent free port pair remains inside this file\'s reserved slot blocks');
}

function _pickPort() {
  return pickPortNumber();
}

// A child that died from a signal (e.g. a test that SIGKILLs the server mid-run to
// simulate a crash, then lets after() call stop()) has exitCode === null and
// signalCode === 'SIGKILL'. Checking exitCode alone treated such a child as still
// alive, so stop() re-armed proc.once('exit') on a process whose 'exit' had already
// fired and never resolved -- the file then hung until the runner's test timeout.
function _hasExited(proc) {
  return proc.exitCode !== null || proc.signalCode !== null;
}

function _killTree(proc, signal) {
  if (!proc || _hasExited(proc)) return;
  try { process.kill(-proc.pid, signal); } catch { try { proc.kill(signal); } catch { /* already gone */ } }
}

const READINESS_IDENTITY_MISMATCH = 'server-fixture readiness identity mismatch';
// Property set on a readiness rejection when the cause was OUR child dying before it could
// serve. Only an auto-picked port may retry that: the number came from the lease, not from
// the caller, so the fixture owns the answer (the next unused lease) rather than the file.
const CHILD_EXITED_BEFORE_READY = 'childExitedBeforeReady';

// Release a response's socket without buffering a body the identity poll does not need.
// The poll runs every 25ms, and an undrained body keeps its connection open on the
// responder -- which matters because the incumbent in these tests releases its port only
// once its connections are gone.
function _drain(res) {
  if (!res || !res.body) return;
  try {
    const cancelled = res.body.cancel();
    if (cancelled && typeof cancelled.catch === 'function') cancelled.catch(() => {}); // HANDLE: body already gone; nothing to report
  } catch { /* expected: the body was already consumed or its socket is already gone */ }
}

// WHO is answering `url` right now?
//   'ours'    -- a 2xx manifest names OUR live child: readiness.
//   'foreign' -- a 2xx manifest names some OTHER process (its pid comes back with the kind):
//                an earlier fixture that has not released its port yet. To a poll it is just
//                "not ready yet"; only a CALLER-PINNED port tells the two apart (see
//                _bootAttempt).
//   'stranger'-- a 2xx /api/services/status from something that is NOT a CTM at all: its
//                manifest route answers 404, or a 2xx manifest that parses but names no
//                ctm.pid. No fixture of ours, draining or orphaned, ever answers that way, so
//                it is never going to release the port for us: on a caller-pinned port it is
//                refused at once (tests-integration/request-zone-kill-switch.test.js).
//   'none'    -- nothing is bound, the socket was reset mid-response (an incumbent
//                releasing the port is exactly that), any other non-2xx, an unparseable
//                body, or our child is already gone.
//
// Never throws: only the caller's own abort (the child exited, or the readiness wall clock in
// _bootAttempt) ends the poll early, and it rejects for us.
async function _identifyResponder(url, proc, signal) {
  if (_hasExited(proc)) return { kind: 'none', pid: null };
  try {
    const statusRes = await testFetch(`${url}/api/services/status`, { signal });
    const statusOk = statusRes.status >= 200 && statusRes.status < 300;
    _drain(statusRes);
    if (!statusOk) return { kind: 'none', pid: null };
    const manifestRes = await testFetch(`${url}/api/instance/manifest`, { signal });
    if (!(manifestRes.status >= 200 && manifestRes.status < 300)) {
      const notCtm = manifestRes.status === 404;
      _drain(manifestRes);
      return { kind: notCtm && !_hasExited(proc) ? 'stranger' : 'none', pid: null };
    }
    let manifest = null;
    try { manifest = await manifestRes.json(); } catch { manifest = null; } // an unparseable body is "not ready yet"
    if (manifest === null) return { kind: 'none', pid: null };
    const pid = manifest && manifest.ctm ? manifest.ctm.pid : null;
    if (typeof pid !== 'number') return { kind: _hasExited(proc) ? 'none' : 'stranger', pid: null };
    if (_hasExited(proc)) return { kind: 'none', pid: null };
    return { kind: pid === proc.pid ? 'ours' : 'foreign', pid };
  } catch {
    // HANDLE: not ready yet -- nothing is bound there, or the incumbent's socket was reset
    // while it released the port. The waitFor poll owns the retry; only its budget, or the
    // caller's abort signal, ends it.
    return { kind: 'none', pid: null };
  }
}

// Does the process answering `url` identify itself as OUR child? On an auto-picked port a
// 2xx alone proves nothing: an earlier fixture that has not released the port yet answers
// 2xx too. A foreign identity is therefore "not ready yet", never a failure.
async function _servesOurChild(url, proc, signal) {
  return (await _identifyResponder(url, proc, signal)).kind === 'ours';
}

// The fixture child ALIVE on each port THIS process booted (port -> proc), maintained for one
// question only: when startServer({ port }) finds a foreign identity, is the port held by
// another LIVE fixture of ours (a caller error: refuse at once, the caller named a port its
// own fixture still owns) or by something else (transient by construction: it has to release
// the port for us to boot, so wait it out -- see _bootAttempt). Entries are removed by the
// handle's own stop(), so a stopped lifetime never keeps its port reserved here.
const _liveByPort = new Map();

// startServer({ dataDir, env, readyTimeoutMs, args, port, requestGuardAssert, requestGuardBaseline })
//   → { port, url, pid, proc, stop(), dispose(), requestGuardTuples(), getLog() }
// `port`: reuse a port from an earlier startServer() result (restart tests boot the
// SAME dataDir on the SAME port after stop()); it must be one this process already
// leased/picked, never an arbitrary literal.
// `requestGuardAssert`: default true -- teardown asserts the child's guard tuples ⊆ the baseline.
// `requestGuardBaseline`: an array of rows, or a path to a JSON file of them; omitted -> the default
//   tests/request-zone-baseline.json.
async function startServer({
  dataDir, env = {}, readyTimeoutMs, args = [], port: reusePort,
  requestGuardAssert = true, requestGuardBaseline = undefined,
} = {}) {
  if (!dataDir) throw new Error('startServer: dataDir is required');
  // The positional data dir is checked BEFORE any port is picked or
  // child spawned -- a marked live dir must refuse here, not boot a server writing into it.
  assertNotLiveData(dataDir, { op: 'start test server' });
  if (reusePort !== undefined && !_usedPorts.has(reusePort)) {
    throw new Error(`startServer: port ${reusePort} was not leased by this process; omit \`port\` to pick one`);
  }
  // A caller-pinned port is started exactly once: a foreign identity on it is refused
  // outright, never retried (the caller named the number, so a foreign answer there is the
  // caller's problem, and the incumbent must not be touched). An auto-picked port gets ONE
  // retry: if our child lost the bind race against an earlier fixture that had not released
  // the port yet, the next unused lease -- the same lease-first order _pickPort() uses -- is
  // the fixture's answer rather than a dead test file.
  const pinned = reusePort !== undefined;
  const maxAttempts = pinned ? 1 : 2;
  const attempts = [];
  // `collect` without an output file records nothing (`_recordCollect` returns early), i.e. it
  // behaves exactly like `off` with no record and no warning. Refuse it at boot instead.
  const guardMode = resolveRequestGuardAssertMode({ explicit: requestGuardAssert });
  if (guardMode.error) throw new Error(`startServer: ${guardMode.error}`);
  // Load AND validate the baseline ONCE, eagerly, before any child is spawned, so a missing,
  // unparseable or non-array baseline fails the BOOT rather than orphaning the child at teardown. A
  // deliberate opt-out (`off`) is not made to read a valid file.
  const baselineRows = guardMode.mode === 'off' ? [] : loadRequestZoneBaseline(requestGuardBaseline);
  // Captured ONCE, before this frame — the consumer file the collect pass attributes records to.
  const consumerFile = _callerTestFile();
  const guardOptions = { requestGuardAssert, requestGuardBaseline, consumerFile, baselineRows };

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    // pickPort() records every port it hands out, so a retry gets the NEXT unused
    // CTM_TEST_RESERVED_PORTS entry, or a fresh OS ephemeral port when none is left.
    const port = pinned ? reusePort : await _pickPort();
    // The ONE place this invariant is asserted now --
    // two call sites (tests-slow/apply-span-server-ingest.test.js,
    // tests-e2e/session-e2e.test.js) used to each carry their own "does NOT use
    // production port" test re-asserting exactly this; both now rely on startServer()
    // throwing here instead (see consolidated).
    if (port === 3456 || port === 3457) {
      throw new Error(`startServer: leased/ephemeral port resolved to the PRIMARY instance (${port}) -- tests never target 3456/3457`);
    }
    const url = `http://127.0.0.1:${port}`;
    // A caller whose env depends on the leased port/url (e.g. CTM_ALLOWED_ORIGINS,
    // a token keyed to the origin) can't know either before startServer() picks
    // one -- `env` may be a function of (port, url) instead of a plain object. Resolved
    // per attempt, so a retried child gets ITS port and origin, never the first one's.
    const resolvedEnv = typeof env === 'function' ? env(port, url) : env;

    // Primary-protection: a caller that spreads its own process.env
    // into `env` inherits the LIVE primary's CTM_PORT=3456 / CTM_DATA_DIR / TLS paths
    // from an agent shell running inside a CTM session -- one such test hit the
    // primary's write-lock before this guard existed. The fixture's generated values
    // are applied LAST, and a caller env that names a primary port or a data dir under
    // ~/.memda is refused outright rather than silently overridden.
    const PRIMARY_PORTS = new Set(['3456', '3457']);
    for (const key of ['CTM_PORT', 'PORT', 'MEMDA_PORT']) {
      if (resolvedEnv[key] !== undefined && PRIMARY_PORTS.has(String(resolvedEnv[key]))) {
        throw new Error(`startServer: env.${key}=${resolvedEnv[key]} is the PRIMARY instance -- tests never target 3456/3457`);
      }
    }
    if (resolvedEnv.CTM_DATA_DIR && /\/\.memda(\/|$)/.test(String(resolvedEnv.CTM_DATA_DIR))) {
      throw new Error(`startServer: env.CTM_DATA_DIR=${resolvedEnv.CTM_DATA_DIR} looks like the live data dir -- pass a mkdtemp'd dataDir instead`);
    }
    // The marker walk on top of the regex above -- it catches a live dir that is
    // NOT spelled `.../.memda/...` (any configured location, the marker walk). Kept alongside the
    // regex so the older, cheaper refusal still fires first for the common shape.
    if (resolvedEnv.CTM_DATA_DIR) {
      assertNotLiveData(resolvedEnv.CTM_DATA_DIR, { op: 'start test server with CTM_DATA_DIR' });
    }
    // A child marked launchd-managed spawns the detached recovery script on exit, which can run
    // `launchctl kickstart -k gui/<uid>/com.memda.server` against the live workbench. Shells inside a
    // CTM session inherit CTM_MANAGED_BY_LAUNCHD=1, so a plain `node --test` would arm it: refuse it
    // from the caller and blank both variables below.
    if (String(resolvedEnv.CTM_MANAGED_BY_LAUNCHD || '') === '1') {
      throw new Error('startServer: env.CTM_MANAGED_BY_LAUNCHD=1 would make the test server a launchd-managed primary (its exit could kickstart the live job) -- tests never set it');
    }
    const { CTM_PORT: _p, CTM_DATA_DIR: _d, CTM_TEST_CHILD_DATA_DIR: _c, CTM_TLS_CERT: _tc, CTM_TLS_KEY: _tk, CTM_MANAGED_BY_LAUNCHD: _m, CTM_LAUNCHD_LABEL: _l, ...callerEnv } = resolvedEnv;

    try {
      return await _bootAttempt({ port, url, dataDir, callerEnv, args, readyTimeoutMs, requireIdentity: !pinned, guardOptions });
    } catch (err) {
      const message = err && err.message !== undefined ? String(err.message) : String(err);
      attempts.push({ port, message, log: (err && err.childLog) || '' });
      // Retry only what a retry can fix: our child died before it served (the port was
      // still held). A readiness timeout with the child alive, or a caller error, is the
      // same answer twice.
      if (!pinned && attempt < maxAttempts && err && err[CHILD_EXITED_BEFORE_READY] === true) continue;
      if (attempts.length > 1 && err && typeof err.message === 'string') {
        err.message += `\nserver-fixture: attempt ${attempt} on port ${port} failed after attempt 1 on port ${attempts[0].port} failed:\n${attempts[0].message}`;
        // Keep BOTH children's logs on the thrown error -- the message tail above is a
        // string a runner receipt may truncate, and attempt 1's child is gone by now.
        if (err && typeof err === 'object') err.childLogs = attempts.map((a) => a.log);
      }
      throw err;
    }
  }
  // Not reachable: every attempt above either returns the handle or throws.
  throw new Error('startServer: no port attempt completed');
}

// Boots ONE child on `port` and resolves readiness for it, or throws a named error carrying
// the child's log tail. `requireIdentity` picks the readiness contract:
//   false (caller-pinned port): today's behaviour -- the first 2xx from whatever answers the
//     URL authorizes the identity probe, and a foreign identity is refused with
//     READINESS_IDENTITY_MISMATCH. No retry; the incumbent is never touched.
//   true (auto-picked port): readiness means "the manifest names OUR child's pid", polled
//     within the same readyTimeoutMs budget and only while the child is alive.
// The child's Memda data dir: the caller's, else the run's (the brokered launcher declares one and
// tests/env-guard.js keeps it), else a fixture-owned <dataDir>/memda-data that is CREATED, because
// consumers realpath it (tests/helpers/auth-supervisor-preload.js refuses a missing dir).
function _childMemdaDataDir(callerEnv, inheritedEnv, dataDir) {
  if (callerEnv.MEMDA_DATA_DIR !== undefined) return callerEnv.MEMDA_DATA_DIR;
  if (inheritedEnv.MEMDA_DATA_DIR) return inheritedEnv.MEMDA_DATA_DIR;
  const dir = path.join(dataDir, 'memda-data');
  require('node:fs').mkdirSync(dir, { recursive: true });
  return dir;
}

// The wall-clock partner of tools/wait-for.js's attempt budget. waitFor normalizes its
// `timeoutMs` internally (normalizeTimeoutMs, NOT exported and tools/wait-for.js is not owned here):
// a positive finite number is used unchanged; anything else is the per-file hang guard, else
// 10_000. This mirrors that rule so the wall clock and the attempt budget measure the SAME span --
// an `undefined`/`null`/non-positive readyTimeoutMs (e.g. terminal-clean-copy.test.js's
// `readyTimeoutMs: undefined`) must NOT collapse the timer to 0ms, which would abort a normal boot
// instantly.
function _effectiveReadyTimeoutMs(readyTimeoutMs) {
  if (typeof readyTimeoutMs === 'number' && Number.isFinite(readyTimeoutMs) && readyTimeoutMs > 0) return readyTimeoutMs;
  return hangGuardMsFor() ?? 10_000;
}

async function _bootAttempt({ port, url, dataDir, callerEnv, args, readyTimeoutMs, requireIdentity, guardOptions = {} }) {
  // The runner scrubs provider credentials only from the children it builds itself
  // (tools/lib-test-env.js buildHermeticTestEnv). A bare `node --test` from a shell inside a
  // CTM session inherits MEMDA_PROVIDER/ANTHROPIC_AUTH_TOKEN/ANTHROPIC_BASE_URL, and a
  // server booted with them is a configured instance (setup-provider-config.js counts an
  // env key or endpoint as runtime access), not the fresh data dir a test asked for. Only
  // the live e2e suite keeps them; a caller that needs one passes it in `env`.
  const inheritedEnv = { ...process.env };
  if (process.env.CTM_TEST_RUN_LIVE_E2E !== '1') {
    for (const key of providerCredentialEnvKeys(inheritedEnv)) delete inheritedEnv[key];
  }
  for (const key of [...SESSION_CREDENTIAL_ENV_KEYS, ...SESSION_AMBIENT_ENV_KEYS]) delete inheritedEnv[key];

  // Fixture boot must not run first-run setup against the package config.
  const fixtureEnv = path.join(dataDir, '.env');
  fs.mkdirSync(dataDir, { recursive: true });
  if (!fs.existsSync(fixtureEnv)) {
    fs.writeFileSync(fixtureEnv, '# Isolated server fixture\n', { flag: 'wx' });
  }

  // re-point the child's primary-port defaults (MEMDA_PORT -> 3457, MEMDA_MCP_GATEWAY_PORT ->
  // 3458) at the FIXED dead port CHILD_DEAD_PORT (nothing listens there, see above). Computed BEFORE the
  // spawn so a caller that named its own value is honoured verbatim, and drawn from NOTHING -- no lease /
  // CTM_TEST_RESERVED_PORTS entry is consumed, so a retried child still gets its own reserved CTM_PORT.
  const deadPortEnv = childDeadPortEnv(callerEnv);

  const proc = spawn(process.execPath, [SERVER_JS_PATH, ...args], {
    env: {
      ...inheritedEnv,
      ...callerEnv,
      ...deadPortEnv,
      CTM_PORT: String(port),
      CTM_DATA_DIR: dataDir,
      // The CTM env guard (tests/env-guard.js) is inherited by every spawned
      // child via NODE_OPTIONS and otherwise REPLACES CTM_DATA_DIR with a fresh
      // mkdtemp'd dir of its own -- this seam tells it dataDir came from a test
      // fixture authority, not the live primary, so it survives verbatim.
      CTM_TEST_CHILD_DATA_DIR: dataDir,
      // The child's OWN Memda data dir, declared HERE instead of inherited. server.js resolves its
      // session-transcript root through lib/memda-transcript.js -> packages/shared/memda-sessions-dir.js,
      // whose last resort is ~/.memda/sessions -- and that file throws
      // (MEMDA_SESSIONS_DIR_REQUIRED_IN_TESTS) whenever CTM_NETWORK_GUARD_CONTEXT ends `-tests`
      // and none of MEMDA_SESSIONS_DIR / MEMDA_DEV_DIR / MEMDA_DATA_DIR is set. The run's env does
      // carry MEMDA_DATA_DIR (tools/lib-test-env.js), but tests/env-guard.js -- preloaded into every
      // test process -- DELETES it unless CTM_TEST_CHILD_DATA_DIR is already set, and only the
      // brokered launcher (tools/test-fixture.js) sets that seam. A runner that builds its child env
      // from tools/lib-test-env.js alone (the export-layout test runner is one) therefore
      // booted this fixture with the data dir already stripped, and the child died at require time
      // instead of serving -- every startServer() test red, in the tools layout too.
      // Declaring it next to CTM_TEST_CHILD_DATA_DIR (the seam the guard honours) makes a boot
      // independent of who built the parent env: the caller's value, else the run's, else a created
      // fixture-owned dir (_childMemdaDataDir above).
      // The property name is the tools spelling on purpose: the OSS export re-spells it
      // (MEMDA_DATA_DIR), so one line serves both layouts.
      MEMDA_DATA_DIR: _childMemdaDataDir(callerEnv, inheritedEnv, dataDir),
      CTM_HOST: '127.0.0.1',
      // Applied last: overrides whatever ...process.env inherited (see the guard above).
      CTM_MANAGED_BY_LAUNCHD: '',
      CTM_LAUNCHD_LABEL: '',
      CTM_TLS_CERT: '',
      CTM_TLS_KEY: '',
      CTM_SKIP_DOTENV: '1',
      // Memda is a separate optional subsystem this fixture doesn't boot. It is disabled by default,
      // and both of the child's primary-port defaults (MEMDA_PORT, MEMDA_MCP_GATEWAY_PORT) are re-pointed
      // at the FIXED dead port CHILD_DEAD_PORT -- never the live primary's 3457/3458, and never a leased
      // port -- above. MEMDA_DISABLED does not stop CTM's Memda reads (server/parts/02-get-memda.js only
      // re-maps the error), so an unset port would dial the workbench; the dead port makes those reads
      // fail cleanly (ECONNREFUSED) instead. A caller that runs a real Memda passes
      // `env: { MEMDA_DISABLED: '0', MEMDA_PORT: ... }` and keeps that port verbatim (see childDeadPortEnv).
      MEMDA_DISABLED: callerEnv.MEMDA_DISABLED !== undefined ? callerEnv.MEMDA_DISABLED : '1',
      // Orphan self-termination (server.js's CTM_EXIT_IF_ORPHANED guard): the child is
      // spawned detached, so a test process that dies WITHOUT running its 'exit' handler
      // (SIGKILL, or a SIGTERM to the test's whole process group from the launcher) never
      // runs the exitCleanup safety net below and leaks the fixture server — which keeps
      // holding its leased port. Default ON here so the child reaps itself within ~2s of
      // losing its parent; a caller can still override it via `env`.
      CTM_EXIT_IF_ORPHANED: callerEnv.CTM_EXIT_IF_ORPHANED !== undefined ? callerEnv.CTM_EXIT_IF_ORPHANED : '1',
    },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let log = '';
  proc.stdout.on('data', (chunk) => { log += chunk.toString(); });
  proc.stderr.on('data', (chunk) => { log += chunk.toString(); });

  // Safety net: if the TEST process itself dies without calling stop(), don't
  // orphan the server (and its process-group children) behind.
  const exitCleanup = () => _killTree(proc, 'SIGKILL');
  process.on('exit', exitCleanup);

  let stopped = false;
  // True once the child's 'exit'/'error' fired before readiness resolved — the only
  // readiness failure an auto-picked port may retry (see CHILD_EXITED_BEFORE_READY).
  let childExitedBeforeReady = false;
  // The NON-asserting teardown primitive. It only kills and awaits exit, so the
  // readiness-failure cleanup below can call it on a child that never listened — it must never
  // fetch from such a child, and must never replace the boot error or its retry marker. The public
  // asserting teardown is built on top of it (see `stop`/`dispose` after readiness resolves).
  function _kill() {
    if (stopped) return Promise.resolve();
    stopped = true;
    process.removeListener('exit', exitCleanup);
    if (_liveByPort.get(port) === proc) _liveByPort.delete(port);
    return new Promise((resolve) => {
      if (_hasExited(proc)) { resolve(); return; }
      let settled = false;
      let killTimer = null;
      // Release the child's stdio pipes on settle: a grandchild that inherited stderr
      // (e.g. lib/claude-desktop-index-client.js stdio 'inherit') keeps them open after
      // the server exits, and an open pipe pins this test process's event loop.
      const finish = () => {
        if (settled) return;
        settled = true;
        if (killTimer) clearTimeout(killTimer);
        proc.stdout?.destroy();
        proc.stderr?.destroy();
        resolve();
      };
      proc.once('exit', finish);
      proc.once('close', finish);
      _killTree(proc, 'SIGTERM');
      killTimer = setTimeout(() => { _killTree(proc, 'SIGKILL'); }, 3000);
    });
  }

  try {
    // Readiness must observe the CHILD's death too, not only HTTP silence: _identifyResponder
    // counts a refused connection as "none" (tools/wait-for.js), so a child that dies at
    // boot — EADDRINUSE fast-retry exhaustion (lib/server-listeners.js onFatal →
    // process.exit(1)) or the boot-listener watchdog — leaves the test polling a dead port
    // until the hang guard, and the launcher then kills the file anonymously with no
    // actionable message. Racing the wait against 'exit'/'error' turns that into a named
    // rejection that still gets the child's log tail from the catch below.
    const ac = new AbortController();
    const onGone = (code, sig) => {
      childExitedBeforeReady = true;
      ac.abort(new Error(`server-fixture child exited before ready (code=${code} signal=${sig})`));
    };
    const onSpawnError = (err) => ac.abort(err);
    proc.once('exit', onGone);
    proc.once('error', onSpawnError);
    // The child can already be gone before this listener exists (a synchronous-boot
    // failure): 'exit' is not replayed, so check the handle directly.
    if (_hasExited(proc)) onGone(proc.exitCode, proc.signalCode);
    // tools/wait-for.js turns `timeoutMs` into an ATTEMPT BUDGET
    // (Math.floor(timeoutMs / intervalMs) + 1) that is consulted ONLY after a poll settles, so it
    // bounds a wait made of SETTLING polls -- not a poll whose promise never settles. The readiness
    // predicate reaches testFetch (tools/test-http.js), whose request has no socket timeout, and
    // before this nothing aborted the controller unless the child died or the spawn failed: a
    // readiness endpoint that ACCEPTS the TCP connection and never answers left the poll pending
    // forever, so the boot ran until the launcher killed the file anonymously. Arm the SAME
    // controller with a wall clock so the budget is real, and pass its signal down so the abort
    // also DESTROYS the in-flight request (no referenced handle survives the abort). The timer is
    // unref'd (it can never hold the test process open) and cleared as soon as the wait settles.
    const readyBudgetMs = _effectiveReadyTimeoutMs(readyTimeoutMs);
    const readyTimer = setTimeout(() => {
      ac.abort(new Error(`server-fixture readiness timed out after ${readyBudgetMs}ms on ${url}`));
    }, readyBudgetMs);
    if (typeof readyTimer.unref === 'function') readyTimer.unref();
    try {
      if (requireIdentity) {
        // Auto-picked port: readiness is "the manifest names OUR live child", and a foreign
        // identity is simply "not ready yet" -- the incumbent is releasing its port, and our
        // child (lib/server-listeners.js retries EADDRINUSE with linear backoff) binds it the
        // moment it can. Same readyTimeoutMs budget, same interval, no extra sleep.
        await waitFor(() => _servesOurChild(url, proc, ac.signal), {
          timeoutMs: readyTimeoutMs,
          intervalMs: 25,
          label: `server-fixture ready on ${url}`,
          signal: ac.signal,
        });
      } else {
        // Caller-pinned port: the identity on it must still be OUR child's, never an
        // incumbent's -- but it need not be ours YET. `startServer({ port })` exists so a
        // file can boot the SAME port for a later lifetime (the "reuses a previously owned
        // port" test, and session-workspace-binding.test.js, whose `local-server` lease is
        // ONE port -- tools/test-runner-adapter.js portCount -- reused by three sequential
        // server lifetimes), and that later boot races the earlier socket's release.
        //
        // Settling readiness on the FIRST 2xx from whatever answered and then refusing once
        // (the old shape) failed whole files before any assertion: an incumbent still
        // draining, or another fixture of an interrupted run still holding this file's
        // leased port (its CTM_EXIT_IF_ORPHANED guard reaps it within ~2s of losing its
        // parent -- server/init/04.js, later under load), answers 2xx while OUR child is
        // still retrying EADDRINUSE (lib/server-listeners.js, 1..5 s). That is
        // a past flake in session-workspace-binding.test.js, seen under high host load.
        //
        // So: a foreign identity that is one of OUR OWN live fixtures is a caller error and
        // is refused at once (unchanged -- server-fixture.test.js "refuses a second
        // fixture"); any other foreign identity is transient by construction (it has to
        // release the port for our child to bind) and is waited out on the same budget and
        // interval the auto-picked path uses. Nothing foreign is echoed, probed-closed,
        // signalled or adopted, and if it is still there when the budget ends -- or our child
        // dies first -- the refusal is the same named identity mismatch as before.
        let foreignAnswered = false;
        await waitFor(async () => {
          const responder = await _identifyResponder(url, proc, ac.signal);
          // A non-CTM listener on the pinned port will never release it for our child:
          // refuse on the first read, exactly as the single-read shape did.
          if (responder.kind === 'stranger') throw new Error(READINESS_IDENTITY_MISMATCH);
          if (responder.kind === 'foreign') {
            const owner = _liveByPort.get(port);
            if (owner && !_hasExited(owner) && owner.pid === responder.pid) {
              throw new Error(READINESS_IDENTITY_MISMATCH); // a live fixture of ours owns the port
            }
            foreignAnswered = true;
          }
          return responder.kind === 'ours';
        }, {
          timeoutMs: readyTimeoutMs,
          intervalMs: 25,
          label: `server-fixture ready on ${url}`,
          signal: ac.signal,
        }).catch((err) => {
          // A foreign 2xx was observed on a port the caller named: report the identity
          // mismatch (the same error the single-read shape raised), never the poll's own
          // abort/timeout text -- but a child that died with nothing foreign on the port
          // keeps its exit reason (tests-integration/server-fixture-child-exit.test.js).
          if (foreignAnswered) throw new Error(READINESS_IDENTITY_MISMATCH);
          throw err;
        });
      }
    } finally {
      clearTimeout(readyTimer);
      proc.removeListener('exit', onGone);
      proc.removeListener('error', onSpawnError);
    }
  } catch (err) {
    // Boot failed: the child never listened, so there is nothing to snapshot and no assertion to
    // make. Kill it with the NON-asserting primitive so this never replaces the boot error (or the
    // CHILD_EXITED_BEFORE_READY retry marker) with a teardown failure.
    await _kill();
    // waitFor's abort rejection reports only "waitFor: <label> aborted" and carries the
    // real reason as `cause` — surface it so the failure names the exit code/signal.
    const causeMessage = err && err.cause && err.cause.message;
    if (causeMessage && !String(err.message).includes(causeMessage)) err.message += `\n${causeMessage}`;
    err.message += `\nserver-fixture log (last 4000 chars):\n${log.slice(-4000)}`;
    if (err && typeof err === 'object') {
      err[CHILD_EXITED_BEFORE_READY] = childExitedBeforeReady;
      // A failed boot throws, so the success handle (and its getLog()) never exists and
      // the child's output survives only as a string tail inside err.message -- which a
      // runner receipt may truncate. Attach the FULL captured log (and a getLog() mirror of
      // the success handle) so a future occurrence is diagnosable from the error itself.
      err.childLog = log;
      if (typeof err.getLog !== 'function') err.getLog = () => log;
    }
    throw err;
  }

  // Readiness resolved: this process now owns the port through THIS child until stop().
  // A refused boot throws from the catch above and never reaches here.
  _liveByPort.set(port, proc);

  // GET /api/diagnostics/db-census -> body.requestGuard.tuples. A timeout / 401 / non-JSON / dead
  // child yields `{status:'unavailable', reason, transient}` — never an exception, and never a silent
  // "no tuples" that a caller would read as "the guard saw nothing".
  //
  // `transient` lets stop() tell an environmental miss from a deterministic one WITHOUT parsing
  // message text: a child that already exited, and any transport error/timeout (an abort or a network
  // error under load), are transient -- they warn. A non-2xx status, a non-JSON body and a body with
  // no `requestGuard.tuples` from a LIVE child are deterministic -- stop() fails on them.
  async function requestGuardTuples() {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error('request-guard snapshot timed out')), REQUEST_GUARD_FETCH_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      if (_hasExited(proc)) return { status: 'unavailable', reason: 'child already exited', transient: true };
      const res = await testFetch(`${url}/api/diagnostics/db-census`, { signal: ac.signal });
      if (!(res.status >= 200 && res.status < 300)) {
        _drain(res);
        return { status: 'unavailable', reason: `db-census answered ${res.status}`, transient: false };
      }
      // Read the body and parse it as two separate steps. testFetch resolves once the headers arrive, so
      // the 5 s abort, or a socket reset, can land DURING the body read. That is transient (load) and
      // only warns. Only a complete body that fails to parse is deterministic, and that fails the file.
      let text;
      try {
        text = await res.text();
      } catch (readError) {
        return { status: 'unavailable', reason: `db-census body read failed: ${(readError && readError.message) || readError}`, transient: true };
      }
      let body = null;
      try { body = JSON.parse(text); } catch { body = null; } // expected: a complete non-JSON body is reported as deterministic unavailability below
      if (!body || typeof body !== 'object') return { status: 'unavailable', reason: 'db-census body was not JSON', transient: false };
      const guard = body.requestGuard;
      if (!guard || !Array.isArray(guard.tuples)) {
        return { status: 'unavailable', reason: 'db-census body carried no requestGuard.tuples', transient: false };
      }
      return {
        status: 'ok', enabled: body.enabled === true, mode: guard.mode, tupleCount: guard.tupleCount, tuples: guard.tuples,
      };
    } catch (error) {
      return { status: 'unavailable', reason: (error && error.message) || String(error), transient: true };
    } finally {
      clearTimeout(timer);
    }
  }

  // Collect pass: append this child's observation to CTM_TEST_REQUEST_GUARD_BASELINE_OUT. One line
  // per observed tuple (the baseline candidates) plus one per-child line (the coverage/vacuity
  // record). Never throws: a collect run must not fail a test just because its record could not be
  // written.
  function _recordCollect(snapshot) {
    const outFile = String(process.env.CTM_TEST_REQUEST_GUARD_BASELINE_OUT || '').trim();
    if (!outFile) return;
    const file = guardOptions.consumerFile || '(unknown)';
    const lines = [JSON.stringify({
      kind: 'child',
      file,
      enabled: snapshot.enabled,
      mode: snapshot.mode,
      tupleCount: snapshot.tupleCount,
      collectedAt: new Date().toISOString(),
    })];
    for (const tuple of snapshot.tuples) {
      lines.push(JSON.stringify({
        kind: 'tuple',
        file,
        method: tuple.method,
        pathname: tuple.pathname,
        op: tuple.op,
        sql: tuple.sql,
        count: tuple.count,
        stack: tuple.stack,
      }));
    }
    try {
      fs.appendFileSync(outFile, `${lines.join('\n')}\n`);
    } catch (error) {
      console.warn(`[server-fixture] could not append request-guard collect record to ${outFile}: ${(error && error.message) || error}`);
    }
  }

  let baselineKeyCache = null;
  function _baselineKeys() {
    if (!baselineKeyCache) {
      // Loaded and validated eagerly in startServer(); this only builds the key set.
      baselineKeyCache = new Set((guardOptions.baselineRows || []).map((row) => guardTupleKey(row)));
    }
    return baselineKeyCache;
  }

  // Public teardown: snapshot tuples -> ALWAYS kill and await exit -> only then reject
  // with the violation. NOTHING above `await _kill()` may throw -- a throw before the kill would
  // orphan the child -- so the snapshot AND the baseline comparison are wrapped, and any error is kept
  // as the failure to rethrow after the kill.
  async function stop() {
    const mode = _requestGuardAssertMode(guardOptions.requestGuardAssert);
    const consumer = guardOptions.consumerFile || '(unknown)';
    let violation = null;
    if (mode !== 'off' && !_hasExited(proc)) {
      try {
        const snapshot = await requestGuardTuples();
        if (snapshot.status === 'ok') {
          // The child was booted with the guard off (CTM_MAIN_DB_TRIPWIRE=0 or
          // CTM_MAIN_DB_REQUEST_MODE=off): it records nothing, so a green teardown proves nothing.
          // Warn loudly -- never fail; some tests turn the guard off deliberately.
          if (snapshot.enabled === false || snapshot.mode === 'off') {
            console.warn(`[server-fixture] guard disabled in child: teardown assertion is vacuous for ${consumer} (enabled=${snapshot.enabled} mode=${snapshot.mode})`);
          }
          if (mode === 'collect') {
            _recordCollect(snapshot);
          } else {
            const known = _baselineKeys();
            const extra = snapshot.tuples.filter((tuple) => !known.has(guardTupleKey(tuple)));
            if (extra.length) {
              violation = new Error(
                `request-zone violation(s) not in tests/request-zone-baseline.json:\n${_formatGuardViolations(extra)}\n`
                + 'Fix the read (snapshot / read-pool), or add a baseline row with owner/evidence/created/expires in its own isolated commit.',
              );
            }
          }
        } else if (snapshot.transient) {
          // A child that already exited, or a transport error/timeout under load: warn only -- an
          // abort or a network error must never red a file.
          console.warn(`[server-fixture] request-guard assertion skipped for ${url}: ${snapshot.reason}`);
        } else {
          // Deterministic unavailability from a LIVE child: a non-2xx db-census status, a non-JSON
          // body, or a body with no requestGuard.tuples. Failing here keeps the whole suite from
          // going vacuously green on an auth or route change. Thrown AFTER the kill below.
          violation = new Error(
            `request-zone teardown assertion failed for ${url}: ${snapshot.reason} -- `
            + 'the request-zone teardown assertion could not read the child\'s guard state',
          );
        }
      } catch (error) {
        violation = violation || error;
      }
    }
    await _kill();
    if (violation) throw violation;
  }
  // One teardown semantic, not two: dispose IS stop.
  const dispose = stop;

  // The NON-asserting teardown, exposed for a caller whose stop is an ERROR path rather than a
  // normal teardown (request-zone-server.start()'s health-check failure): it kills and awaits exit
  // only — it never snapshots, so a snapshot failure can never replace the boot/health error the
  // caller is about to rethrow. Normal teardown uses stop()/dispose(), which do assert.
  const stopNonAsserting = _kill;

  return { port, url, pid: proc.pid, proc, stop, stopNonAsserting, dispose, requestGuardTuples, getLog: () => log };
}

module.exports = {
  startServer,
  pickPort,
  pickPortNumber,
  pickAdjacentPorts,
  childDeadPortEnv,
  CHILD_DEAD_PORT,
  CHILD_DEAD_PORT_KEYS,
  SESSION_CREDENTIAL_ENV_KEYS,
  SESSION_AMBIENT_ENV_KEYS,
  REQUEST_GUARD_ASSERT_OPT_OUT,
  REQUEST_ZONE_BASELINE_DEFAULT,
  normalizeGuardTuple,
  guardTupleKey,
  loadRequestZoneBaseline,
  requestGuardAssertMode,
  resolveRequestGuardAssertMode,
};
