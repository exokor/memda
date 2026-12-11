'use strict';

// The chrome-door STATUS probe.
//
// Unit: every dependency (`platform`, `env`, `readFile`, `execFile`, `now`) is injected, so nothing
// here reads the machine's real profile, spawns `lsof`, or opens a socket. The cases pin two facts:
// `DevToolsActivePort` is NEVER removed (so its port must be probed), and the toggle's record is
// `Local State`'s `devtools.remote_debugging.user-enabled`.

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  chromeStatus,
  userDataDirFor,
  _resetChromeStatusCacheForTests,
  TCP_STATE_LISTEN,
  DARWIN_LSOF,
} = require('../lib/chrome-door/status');

const PROFILE = '/tmp/chrome-door-status-profile';
const ACTIVE_PORT = path.join(PROFILE, 'DevToolsActivePort');
const LOCAL_STATE = path.join(PROFILE, 'Local State');

/** A `readFile(path, 'utf8')` stub over a literal map; an absent key throws ENOENT like the real one. */
function reader(files) {
  const calls = [];
  const readFile = async (file) => {
    calls.push(file);
    if (Object.prototype.hasOwnProperty.call(files, file)) return files[file];
    throw Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' });
  };
  readFile.calls = calls;
  return readFile;
}

/** `/proc/net/tcp{,6}` rows for one listening socket. */
function procNet(rows) {
  const header = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n';
  return header + rows.map((row, index) => `   ${index}: ${row} 00000000:0000 ${TCP_STATE_LISTEN} 00000000:00000000 00:00000000 00000000     0        0 ${index} 1 0000000000000000 100 0 0 10 0\n`).join('');
}

// The kernel's loopback spellings (per-32-bit-word little-endian hex).
const V4_LOOPBACK = (port) => `0100007F:${port.toString(16).toUpperCase().padStart(4, '0')}`;
const V6_LOOPBACK = (port) => `00000000000000000000000001000000:${port.toString(16).toUpperCase().padStart(4, '0')}`;
const V4_OTHER = (port) => `0A010203:${port.toString(16).toUpperCase().padStart(4, '0')}`;

/** Local State carrying the toggle. */
const localState = (enabled) => JSON.stringify({ devtools: { remote_debugging: { 'user-enabled': enabled } } });

// The darwin probe's failure REPORT is itself asserted, so the test owns console.warn for the
// duration of each case (captured, never printed) and always restores it.
let warnings = [];
let realWarn = null;

beforeEach(() => {
  _resetChromeStatusCacheForTests();
  warnings = [];
  realWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.map(String).join(' ')); };
});

afterEach(() => {
  if (realWarn) console.warn = realWarn;
  realWarn = null;
});

test('the profile dir defaults per platform and an explicit env override wins', () => {
  const home = '/home/tester';
  assert.equal(
    userDataDirFor({ platform: 'linux', env: {}, home }),
    path.join(home, '.config', 'google-chrome'),
  );
  assert.equal(
    userDataDirFor({ platform: 'darwin', env: {}, home }),
    path.join(home, 'Library', 'Application Support', 'Google', 'Chrome'),
  );
  assert.equal(
    userDataDirFor({ platform: 'linux', env: { CTM_CHROME_USER_DATA_DIR: '/tmp/disposable' }, home }),
    '/tmp/disposable',
  );
});

test('Local State true / false / missing decides userEnabled', async () => {
  const port = 9222;
  const base = { platform: 'linux', env: {}, cache: null, userDataDir: PROFILE };

  const on = await chromeStatus({
    ...base,
    readFile: reader({
      [ACTIVE_PORT]: `${port}\n/devtools/browser/abc`,
      [LOCAL_STATE]: localState(true),
      '/proc/net/tcp': procNet([V4_LOOPBACK(port)]),
    }),
  });
  assert.equal(on.userEnabled, true);
  assert.equal(on.port, port);
  assert.equal(on.listening, true);
  assert.equal(on.userDataDir, PROFILE, 'an explicit profile dir is reported verbatim');

  const off = await chromeStatus({
    ...base,
    readFile: reader({ [ACTIVE_PORT]: `${port}\n/devtools/browser/abc`, [LOCAL_STATE]: localState(false) }),
  });
  assert.equal(off.userEnabled, false, 'the toggle is off');
  assert.equal(off.port, port, 'the stale file still names a port');

  const missing = await chromeStatus({ ...base, readFile: reader({}) });
  assert.deepEqual(missing, { userEnabled: false, port: null, listening: false, userDataDir: PROFILE });

  // A Local State this process cannot parse is NOT evidence the toggle is on.
  const broken = await chromeStatus({ ...base, readFile: reader({ [ACTIVE_PORT]: `${port}\n`, [LOCAL_STATE]: 'not json' }) });
  assert.equal(broken.userEnabled, false);
  // …and a malformed port line is null, not NaN.
  const badPort = await chromeStatus({ ...base, readFile: reader({ [ACTIVE_PORT]: 'not-a-port\nmore' }) });
  assert.equal(badPort.port, null);
});

test('a stale DevToolsActivePort is NOT listening', async () => {
  const port = 42443; // an arbitrary port that is not listening
  const readFile = reader({
    [ACTIVE_PORT]: `${port}\n/devtools/browser/dead`,
    [LOCAL_STATE]: localState(true),
    // Somebody else's port is listening — never this one.
    '/proc/net/tcp': procNet([V4_LOOPBACK(9222)]),
  });
  const status = await chromeStatus({ platform: 'linux', env: {}, readFile, cache: null, userDataDir: PROFILE });
  assert.equal(status.port, port);
  assert.equal(status.listening, false, 'the file alone proves nothing');
});

test('listening is read off /proc/net/tcp{,6} for the loopback address only', async () => {
  const port = 9222;
  const base = { platform: 'linux', env: {}, cache: null, userDataDir: PROFILE };
  const files = { [ACTIVE_PORT]: `${port}\n/devtools/browser/abc`, [LOCAL_STATE]: localState(true) };

  const v4 = await chromeStatus({ ...base, readFile: reader({ ...files, '/proc/net/tcp': procNet([V4_LOOPBACK(port)]) }) });
  assert.equal(v4.listening, true, 'v4 loopback LISTEN');

  const v6 = await chromeStatus({ ...base, readFile: reader({ ...files, '/proc/net/tcp6': procNet([V6_LOOPBACK(port)]) }) });
  assert.equal(v6.listening, true, 'v6 loopback LISTEN');

  const other = await chromeStatus({ ...base, readFile: reader({ ...files, '/proc/net/tcp': procNet([V4_OTHER(port)]) }) });
  assert.equal(other.listening, false, 'a non-loopback local address is not the door');

  const wrongPort = await chromeStatus({ ...base, readFile: reader({ ...files, '/proc/net/tcp': procNet([V4_LOOPBACK(9223)]) }) });
  assert.equal(wrongPort.listening, false, 'another port is not this profile');

  // A table that cannot be read at all contributes no rows.
  const noProc = await chromeStatus({ ...base, readFile: reader(files) });
  assert.equal(noProc.listening, false);

  // The linux path is UNCHANGED — procfs only, never a spawn (and no warn to emit).
  const neverSpawn = await chromeStatus({
    ...base,
    readFile: reader({ ...files, '/proc/net/tcp': procNet([V4_LOOPBACK(port)]) }),
    execFile: () => { throw new Error('linux must not spawn a probe'); },
  });
  assert.equal(neverSpawn.listening, true, 'linux answers from /proc/net/tcp{,6} alone');
  assert.deepEqual(warnings, [], 'the linux probe never warns');
});

test('darwin runs /usr/sbin/lsof -nP -iTCP:<port> -sTCP:LISTEN by ABSOLUTE path, and any row means listening', async () => {
  const port = 9222;
  const seen = [];
  const execFile = (file, args, options, cb) => {
    seen.push({ file, args, options });
    cb(null, 'COMMAND   PID  USER   FD   TYPE   DEVICE SIZE/OFF NODE NAME\nGoogle  501 owner  42u  IPv4 0x123      0t0  TCP 127.0.0.1:9222 (LISTEN)\n');
  };
  const readFile = reader({ [ACTIVE_PORT]: `${port}\n/devtools/browser/abc`, [LOCAL_STATE]: localState(true) });
  const status = await chromeStatus({ platform: 'darwin', env: {}, readFile, execFile, cache: null, userDataDir: PROFILE });
  assert.equal(status.listening, true);
  assert.equal(status.userDataDir, PROFILE, 'an explicit profile dir wins over the platform default');
  assert.equal(DARWIN_LSOF, '/usr/sbin/lsof', 'macOS ships lsof only at /usr/sbin/lsof');
  assert.deepEqual(seen[0], { file: DARWIN_LSOF, args: ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN'], options: { timeout: 3000 } });
  assert.deepEqual(warnings, [], 'a healthy probe is silent');
});

test('a probe that cannot RUN (ENOENT) reports and still answers listening:false — once per code', async () => {
  const port = 9222;
  const readFile = reader({ [ACTIVE_PORT]: `${port}\n/devtools/browser/abc`, [LOCAL_STATE]: localState(true) });
  const enoent = (file, args, options, cb) => {
    cb(Object.assign(new Error(`spawn ${file} ENOENT`), { code: 'ENOENT' }), '');
  };

  const status = await chromeStatus({ platform: 'darwin', env: {}, readFile, execFile: enoent, cache: null, userDataDir: PROFILE });
  assert.equal(status.listening, false, 'ENOENT is not proof that Chrome is listening');
  assert.equal(warnings.length, 1, 'ENOENT is REPORTED, not swallowed (the earlier false negative)');
  assert.match(warnings[0], /^\[chrome-door\] lsof probe failed: .*ENOENT/);

  // The probe repeats every 5 s (`cache: null` here means every call re-probes): the report is once
  // per distinct code, not once per call, so a permanently broken lsof does not spam the log.
  const again = await chromeStatus({ platform: 'darwin', env: {}, readFile, execFile: enoent, cache: null, userDataDir: PROFILE });
  assert.equal(again.listening, false);
  assert.deepEqual(warnings, [warnings[0]], 'no second report for the code already reported');

  // A DIFFERENT code is a different fault, and is reported on its own.
  await chromeStatus({
    platform: 'darwin',
    env: {},
    readFile,
    execFile: (file, args, options, cb) => cb(Object.assign(new Error('lsof: permission denied'), { code: 'EACCES' }), ''),
    cache: null,
    userDataDir: PROFILE,
  });
  assert.equal(warnings.length, 2, 'a new code reports once');
  assert.match(warnings[1], /EACCES|permission denied/);
});

test('lsof exit 1 is the silent "no row" answer, and a launcher that throws reports', async () => {
  const port = 9222;
  const readFile = reader({ [ACTIVE_PORT]: `${port}\n/devtools/browser/abc`, [LOCAL_STATE]: localState(true) });

  // exit 1 (no matching row) is "not listening", not a fault — silently.
  const empty = await chromeStatus({
    platform: 'darwin',
    env: {},
    readFile,
    execFile: (file, args, options, cb) => cb(Object.assign(new Error('exit 1'), { code: 1 }), ''),
    cache: null,
    userDataDir: PROFILE,
  });
  assert.equal(empty.listening, false);
  assert.deepEqual(warnings, [], 'exit 1 is the normal empty answer');

  _resetChromeStatusCacheForTests();
  const faulted = await chromeStatus({
    platform: 'darwin',
    env: {},
    readFile,
    execFile: () => { throw Object.assign(new Error('lsof is not installed'), { code: 'ENOENT' }); },
    cache: null,
    userDataDir: PROFILE,
  });
  assert.equal(faulted.listening, false, 'a probe that cannot run proves nothing');
  assert.equal(warnings.length, 1, 'a throw is reported as well');
});

test('CTM_CHROME_USER_DATA_DIR is a dev profile — userEnabled true by construction', async () => {
  const dir = '/tmp/disposable-profile';
  const status = await chromeStatus({
    platform: 'linux',
    env: { CTM_CHROME_USER_DATA_DIR: dir },
    // No Local State at all: a disposable `--remote-debugging-port` profile has none to read.
    readFile: reader({ [path.join(dir, 'DevToolsActivePort')]: '9333\n/devtools/browser/xyz' }),
    cache: null,
  });
  assert.equal(status.userDataDir, dir);
  assert.equal(status.userEnabled, true, 'the override IS the enablement');
  assert.equal(status.port, 9333);
  assert.equal(status.listening, false, 'nothing is listening on this box');
});

test('the answer is cached for 5 s and re-probed after', async () => {
  const port = 9222;
  const readFile = reader({ [ACTIVE_PORT]: `${port}\n`, [LOCAL_STATE]: localState(true), '/proc/net/tcp': procNet([V4_LOOPBACK(port)]) });
  let clock = 1_000_000;
  const deps = { platform: 'linux', env: {}, readFile, now: () => clock, userDataDir: PROFILE };
  const first = await chromeStatus(deps);
  const readsAfterFirst = readFile.calls.length;
  assert.ok(readsAfterFirst > 0);
  clock += 4000;
  const second = await chromeStatus(deps);
  assert.deepEqual(second, first);
  assert.equal(readFile.calls.length, readsAfterFirst, 'within 5 s the probe does not run again');
  clock += 2000; // now 6 s after the first probe
  await chromeStatus(deps);
  assert.ok(readFile.calls.length > readsAfterFirst, 'after 5 s the probe runs again');
});
