'use strict';

// The chrome-door STATUS probe.
//
// Typed enablement. The host reports
//
//   chromeStatus = { userEnabled, port, listening, userDataDir }
//
// WITHOUT ever connecting to Chrome and WITHOUT speaking CDP: no socket to Chrome is opened here, no
// `/json/version` is fetched. Two independent facts are read, and BOTH are needed:
//
//   userEnabled  Chrome's own toggle, recorded in the profile's `Local State` JSON as
//                `devtools.remote_debugging.user-enabled === true` (ticking
//                chrome://inspect/#remote-debugging makes the key appear immediately).
//   port         line 1 of `<user-data-dir>/DevToolsActivePort`.
//   listening    that port is in TCP LISTEN on loopback.
//
// Why `listening` and not "the file exists": `DevToolsActivePort`
// is written when remote debugging starts and is NEVER removed — it survived a clean `Browser.close`
// (exit code 0) and a SIGKILL — so its presence only means "a remote-debugged Chrome has run in this
// profile at least once". The port must be probed, and a stale file whose port is not listening is
// exactly the `chrome_not_running` case lib/chrome-door/executor.js refuses on.
//
// Linux probe: parse `/proc/net/tcp` and `/proc/net/tcp6` for that LOCAL port in state `0A` (LISTEN) on
// a loopback address. macOS probe: `lsof -nP -iTCP:<port> -sTCP:LISTEN` — true iff it printed any row.
//
// Every dependency is injected (`platform`, `env`, `readFile`, `execFile`, `now`), so this module is a
// pure function of those and a unit test needs no procfs, no lsof and no Chrome.

const path = require('node:path');
const os = require('node:os');

// Darwin and linux profile roots. Windows is not a CTM host platform.
const DARWIN_USER_DATA_REL = path.join('Library', 'Application Support', 'Google', 'Chrome');
const LINUX_USER_DATA_REL = path.join('.config', 'google-chrome');

// lsof lives only at /usr/sbin/lsof on macOS, and a launchd-hosted CTM runs with a PATH
// (/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin) that does
// NOT contain /usr/sbin. A bare `execFile('lsof', …)` therefore failed ENOENT and the old code read
// ENOENT as "no row", reporting `listening:false` while Chrome sat in TCP LISTEN on loopback. The
// door's status gate
// then stayed closed and every session saw only `list_pages`. Absolute path on darwin; linux keeps
// the procfs probe and never spawns anything.
const DARWIN_LSOF = '/usr/sbin/lsof';

const LOCAL_STATE_FILE = 'Local State';
const ACTIVE_PORT_FILE = 'DevToolsActivePort';

// The TCP LISTEN state in /proc/net/tcp{,6}'s `st` column.
const TCP_STATE_LISTEN = '0A';
// The loopback `local_address` spellings, in the kernel's per-word little-endian hex:
//   127.0.0.1          0100007F
//   ::1                00000000000000000000000001000000
//   ::ffff:127.0.0.1   0000000000000000FFFF00000100007F
const LOOPBACK_V4 = new Set(['0100007f']);
const LOOPBACK_V6 = new Set(['00000000000000000000000001000000', '0000000000000000ffff00000100007f']);

// A cheap probe (it runs before door calls), so the answer is cached for 5 s.
const CACHE_TTL_MS = 5000;

/**
 * The profile dir: `CTM_CHROME_USER_DATA_DIR` wins, else the platform default. A caller may
 * pass an explicit `home` for a test that cannot set an env var.
 */
function userDataDirFor({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  const override = String((env && env.CTM_CHROME_USER_DATA_DIR) || '').trim();
  if (override) return override;
  return platform === 'darwin'
    ? path.join(home, DARWIN_USER_DATA_REL)
    : path.join(home, LINUX_USER_DATA_REL);
}

/** Line 1 of `<userDataDir>/DevToolsActivePort` as a positive port, or null. Never throws. */
async function readActivePort(readFile, file) {
  let raw = '';
  try {
    raw = String(await readFile(file, 'utf8'));
  } catch {
    // expected: no DevToolsActivePort (Chrome never ran with remote debugging here) — port stays null
    return null;
  }
  const port = Number.parseInt(String(raw).split('\n')[0].trim(), 10);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

/** `devtools.remote_debugging.user-enabled === true` in Local State, or false. Never throws. */
async function readUserEnabled(readFile, file) {
  let raw = '';
  try {
    raw = String(await readFile(file, 'utf8'));
  } catch {
    // expected: no Local State (fresh profile, or Chrome never started here) — the toggle is off
    return false;
  }
  try {
    const parsed = JSON.parse(raw);
    const devtools = parsed && typeof parsed === 'object' ? parsed.devtools : null;
    const remote = devtools && typeof devtools === 'object' ? devtools.remote_debugging : null;
    return Boolean(remote && typeof remote === 'object' && remote['user-enabled'] === true);
  } catch {
    // REPORT via false: a Local State this process cannot parse is not evidence the toggle is ON
    return false;
  }
}

/**
 * Is `port` in TCP LISTEN on loopback, per the injected procfs reads? `readFile(path, 'utf8')` is
 * consulted for both tables; an unreadable table simply contributes no rows.
 */
async function listeningInProcNet(readFile, port) {
  const wanted = port.toString(16).toUpperCase().padStart(4, '0');
  for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text = '';
    try {
      text = String(await readFile(table, 'utf8'));
    } catch {
      continue; // expected: no IPv6 table (or no procfs) — the other table still answers
    }
    const lines = text.split('\n');
    // Row 0 is the column header; every later row is `sl local_address rem_address st …`.
    for (let i = 1; i < lines.length; i += 1) {
      const fields = lines[i].trim().split(/\s+/);
      if (fields.length < 4) continue;
      if (fields[3].toUpperCase() !== TCP_STATE_LISTEN) continue;
      const [ipHex, portHex] = fields[1].split(':');
      if (!ipHex || !portHex) continue;
      if (portHex.toUpperCase() !== wanted) continue;
      const address = ipHex.toLowerCase();
      if (table.endsWith('tcp6') ? LOOPBACK_V6.has(address) : LOOPBACK_V4.has(address)) return true;
    }
  }
  return false;
}

/**
 * darwin: `lsof -nP -iTCP:<port> -sTCP:LISTEN` printed at least one row.
 * The binary is addressed as DARWIN_LSOF (absolute), because the hub CTM's launchd PATH has no
 * /usr/sbin — the false negative; a spawn failure is reported and still answers false.
 *
 * The launcher is called in METHOD position on the injected `io` bag — the same convention
 * lib/host-stats.js and lib/session-resource-sampler.js use, and for the same reason: a bare
 * `execFile(` in lib/** reads as a NEW, unledgered main-thread spawn site to
 * bin/main-thread-lint.js's process-launch ratchet. The production default is
 * lib/process-launch.js's own `execFile` (the boot-time spawn broker, whose rules make it
 * byte-for-byte node's call in a process that never started the broker), so this module requires no
 * `node:child_process` at all and the site is BROKERED by construction.
 */
function defaultLauncher() {
  return require('../process-launch');
}

// A probe that could not RUN (ENOENT: lsof absent from PATH; EACCES; a signal) is not evidence that
// nothing is listening — that was exactly the false negative — so it is REPORTED. The probe
// repeats every 5 s, so the report is emitted once per distinct failure code, not once per call.
const _warnedProbeFailures = new Set();

function warnProbeFailureOnce(code, detail) {
  const key = String(code == null || code === '' ? 'unknown' : code);
  if (_warnedProbeFailures.has(key)) return;
  _warnedProbeFailures.add(key);
  console.warn(`[chrome-door] lsof probe failed: ${detail}`);
}

function listeningInLsof(io, port) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      io.execFile(DARWIN_LSOF, ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN'], { timeout: 3000 }, (error, stdout) => {
        if (error) {
          // expected: lsof exits 1 when nothing matches — "no row" is the answer, not a fault
          if (error.code === 1) return done(false);
          // REPORT: a probe that could not run is UNPROVEN, and an unproven negative must not read as
          // "nothing is listening". Still answer false — the caller's gate stays shut — but say so.
          warnProbeFailureOnce(error.code, error.message || error);
          return done(false);
        }
        done(String(stdout || '').split('\n').some((line) => line.trim().length > 0));
      });
    } catch (error) {
      // REPORT: a launcher that throws on spawn reports the same way the callback path does
      warnProbeFailureOnce(error && error.code, error && error.message ? error.message : error);
      done(false); // the answer stays "not proven listening"
    }
  });
}

// The 5 s cache. Keyed by platform + profile dir, so two different profiles (a /ctm-dev instance
// driving a disposable Chrome beside the owner's own) never read each other's answer.
let _cache = new Map();

/**
 * @param {{ platform?: string, env?: object, home?: string, readFile?: Function, execFile?: Function,
 *           now?: () => number, cache?: { get: Function, set: Function }|null }} deps
 * @returns {Promise<{userEnabled: boolean, port: number|null, listening: boolean, userDataDir: string}>}
 */
async function chromeStatus(deps = {}) {
  const platform = deps.platform || process.platform;
  const env = deps.env || process.env;
  const readFile = deps.readFile || require('node:fs').promises.readFile;
  const launcher = typeof deps.execFile === 'function' ? { execFile: deps.execFile } : defaultLauncher();
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const cache = deps.cache === undefined ? _cache : deps.cache;

  const userDataDir = deps.userDataDir || userDataDirFor({ platform, env, home: deps.home });
  const key = `${platform}\u0000${userDataDir}`;
  const cached = cache && typeof cache.get === 'function' ? cache.get(key) : null;
  if (cached && now() - cached.at < CACHE_TTL_MS) return { ...cached.value };

  const port = await readActivePort(readFile, path.join(userDataDir, ACTIVE_PORT_FILE));
  // A dev/test profile launched by CTM with `--remote-debugging-port` IS a profile whose
  // remote debugging is on by construction — there is no owner toggle to read and no `Local State`
  // guarantee (a fresh mkdtemp profile has none) — so `CTM_CHROME_USER_DATA_DIR` set means
  // `userEnabled: true`. This is what lets a /ctm-dev instance drive a disposable Chrome.
  const override = String((env && env.CTM_CHROME_USER_DATA_DIR) || '').trim();
  const userEnabled = override
    ? true
    : await readUserEnabled(readFile, path.join(userDataDir, LOCAL_STATE_FILE));
  const listening = port === null
    ? false
    : platform === 'darwin'
      ? await listeningInLsof(launcher, port)
      : await listeningInProcNet(readFile, port);

  const value = { userEnabled, port, listening, userDataDir };
  if (cache && typeof cache.set === 'function') cache.set(key, { at: now(), value });
  return { ...value };
}

/** Drop the 5 s cache (tests only — a probe is otherwise bounded by its own TTL). */
function _resetChromeStatusCacheForTests() {
  _cache = new Map();
  // The probe-failure report is once-per-distinct-code per process, so a test that asserts the report
  // must start from a clean slate — otherwise the first case would consume the single warning.
  _warnedProbeFailures.clear();
}

module.exports = {
  chromeStatus,
  userDataDirFor,
  listeningInLsof,
  _resetChromeStatusCacheForTests,
  CACHE_TTL_MS,
  LOCAL_STATE_FILE,
  ACTIVE_PORT_FILE,
  TCP_STATE_LISTEN,
  DARWIN_LSOF,
};
