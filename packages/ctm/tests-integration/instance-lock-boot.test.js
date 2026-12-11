'use strict';

// The single-instance lock and the bind order, proven with REAL server.js children.
//
// Two processes on one data dir — the second is refused with `instance_locked` naming the
//          holder's pid; after the holder is SIGKILLed a third reclaims the stale socket.
// A second CTM on the holder's data dir exits 75 BEFORE it binds any TCP port.
// A second CTM with its OWN data dir and the holder's primary port exits 75, never starts
//          the LAN listener, and writes a `boot` row to its own restart ledger.
//
// Ports are leased through tests/helpers/server-fixture.js (never a Math.random() port, never
// 3456/3457). The shared fixture boots the HOLDER (real readiness); the children that must EXIT are
// spawned directly, because startServer()'s contract is "wait until ready", not "observe the exit".

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const {
  startServer,
  pickPortNumber,
  SESSION_CREDENTIAL_ENV_KEYS,
  SESSION_AMBIENT_ENV_KEYS,
} = require('../tests/helpers/server-fixture');
const { providerCredentialEnvKeys } = require('../../../tools/lib-test-env');
const { waitFor } = require('../../../tools/wait-for');
const instanceLock = require('../lib/instance-lock');

const SERVER_JS_PATH = path.join(__dirname, '..', 'server.js');
const TMP_ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-instance-lock-boot-')));
const LOCK_NAME = 'ctm-instance.sock';

test.after(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function dataDirFor(name) {
  const dir = path.join(TMP_ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// The child environment: the same seams tests/helpers/server-fixture.js uses (the env-guard preload
// strips an inherited CTM_DATA_DIR unless CTM_TEST_CHILD_DATA_DIR names it), plus an explicit ledger
// path inside the child's OWN data dir so the boot row this test asserts on is never confused with a
// row another concurrent file wrote to the run-wide ledger.
function childEnv({ dataDir, port, memdaDir, ledgerPath }) {
  const env = { ...process.env };
  if (process.env.CTM_TEST_RUN_LIVE_E2E !== '1') {
    for (const key of providerCredentialEnvKeys(env)) delete env[key];
  }
  for (const key of [...SESSION_CREDENTIAL_ENV_KEYS, ...SESSION_AMBIENT_ENV_KEYS]) delete env[key];
  return {
    ...env,
    CTM_PORT: String(port),
    CTM_DATA_DIR: dataDir,
    CTM_TEST_CHILD_DATA_DIR: dataDir,
    MEMDA_DATA_DIR: memdaDir,
    CTM_RESTART_LEDGER_PATH: ledgerPath,
    CTM_HOST: '127.0.0.1',
    CTM_MANAGED_BY_LAUNCHD: '',
    CTM_LAUNCHD_LABEL: '',
    CTM_TLS_CERT: '',
    CTM_TLS_KEY: '',
    CTM_SKIP_DOTENV: '1',
    MEMDA_DISABLED: '1',
    CTM_EXIT_IF_ORPHANED: '0',
  };
}

function spawnCtm({ dataDir, port, memdaDir = path.join(dataDir, 'memda-data'), ledgerPath = path.join(dataDir, 'logs', 'restart-ledger.jsonl') }) {
  fs.mkdirSync(dataDir, { recursive: true });
  const envFile = path.join(dataDir, '.env');
  if (!fs.existsSync(envFile)) fs.writeFileSync(envFile, '# instance-lock integration fixture\n', { flag: 'wx' });
  const proc = spawn(process.execPath, [SERVER_JS_PATH], {
    env: childEnv({ dataDir, port, memdaDir, ledgerPath }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  proc.stdout.on('data', (chunk) => { log += chunk.toString(); });
  proc.stderr.on('data', (chunk) => { log += chunk.toString(); });
  return { proc, getLog: () => log, ledgerPath };
}

// The exit wait goes through the shared poller, whose default deadline IS the file's hang guard
// (tools/wait-for.js hangGuardMsFor) — never a short local literal (test-timing).
async function waitForExit(proc) {
  await waitFor(() => proc.exitCode !== null || proc.signalCode !== null, {
    label: `ctm child ${proc.pid} exit`,
  });
  return { code: proc.exitCode, signal: proc.signalCode };
}

// Is anything listening on `port` on loopback? Answers `{ refused: true }` only for ECONNREFUSED —
// the proof "no process ever bound this port".
function probePort(port, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      try { socket.destroy(); } catch { /* the socket may already be closed */ }
      resolve(result);
    };
    socket.setTimeout(timeoutMs, () => finish({ refused: false, reason: 'timeout' }));
    socket.once('connect', () => finish({ refused: false, reason: 'connected' }));
    socket.once('error', (err) => finish({ refused: err.code === 'ECONNREFUSED', reason: err.code }));
  });
}

function readLedgerRows(filePath) {
  let raw = '';
  try { raw = fs.readFileSync(filePath, 'utf8'); } catch { return []; }
  return raw.split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
}

// The holder's synchronous record, written next to the socket by lib/instance-lock.js when the bind
// succeeds. `assertSidecarPresent` is the precondition every case shares: without a
// sidecar the boot can only be refused asynchronously — AFTER `initDb()` — which is the defect.
const SIDECAR_NAME = `${LOCK_NAME}.owner`;

function assertSidecarPresent(dataDir) {
  assert.equal(
    fs.existsSync(path.join(dataDir, SIDECAR_NAME)),
    true,
    `the live holder published its synchronous sidecar ${SIDECAR_NAME} under ${dataDir}`,
  );
}


test('a second CTM on the holder data dir exits 75 naming the holder pid and binds no TCP port', async (t) => {
  const dataDir = dataDirFor('ac1a-holder');
  const holder = await startServer({ dataDir });
  t.after(async () => { try { await holder.stopNonAsserting(); } catch { /* the holder may already be reaped */ } });

  const secondPort = await pickPortNumber();
  const second = spawnCtm({ dataDir, port: secondPort });
  const exit = await waitForExit(second.proc);

  assert.equal(exit.code, 75, `the second CTM exits EX_TEMPFAIL; log:\n${second.getLog()}`);
  assert.match(
    second.getLog(),
    new RegExp(`\\[instance-lock\\] another CTM holds .*${LOCK_NAME} \\(pid ${holder.pid}\\)`),
    'the boot log names the holder pid',
  );
  assert.doesNotMatch(
    second.getLog(),
    /\[startup\] primary port/,
    'it died at the lock, never reaching the foreign-port exit',
  );
  assert.equal((await probePort(secondPort)).refused, true, 'the second CTM never bound its TCP port');
  assert.equal(fs.existsSync(path.join(dataDir, LOCK_NAME)), true, 'the holder still owns the lock');
});

test('a second CTM exits 75 with no `[db]`/`[main-write]` line while the holder is alive and its write lock is FREE', async (t) => {
  const dataDir = dataDirFor('r4-sync-holder');
  const holder = await startServer({ dataDir });
  t.after(async () => { try { await holder.stopNonAsserting(); } catch { /* the holder may already be reaped */ } });
  assertSidecarPresent(dataDir);

  // The holder is ALIVE but IDLE: it is not holding the shared core.db write lock, so nothing stops
  // this boot's `initDb()` from SUCCEEDING and running the whole boot-migration suite over the
  // holder's database — except the SYNCHRONOUS sidecar pre-check in lib/instance-lock.js, which
  // init/04.js consults before it opens the DB. This is the case the async socket arm alone loses: it
  // refuses only after `initDb()` has already written migrations (the pre-fix failure this pins).
  const secondPort = await pickPortNumber();
  const second = spawnCtm({ dataDir, port: secondPort });
  const exit = await waitForExit(second.proc);

  assert.equal(exit.code, 75, `the second CTM exits EX_TEMPFAIL; log:\n${second.getLog()}`);
  assert.match(
    second.getLog(),
    new RegExp(`\\[instance-lock\\] another CTM holds .*${LOCK_NAME} \\(pid ${holder.pid}\\)`),
    `the boot log names the live holder's socket and pid; log:\n${second.getLog()}`,
  );
  // The substantive property: NOTHING in the boot touched the holder's database. Any `[db]` or
  // `[main-write]` line proves the boot got past the open into createTables()/runMigrations() —
  // exactly the damage this guards against.
  assert.doesNotMatch(
    second.getLog(),
    /\[db\]|\[main-write\]/,
    `the second CTM refused before opening core.db; log:\n${second.getLog()}`,
  );
  assert.equal((await probePort(secondPort)).refused, true, 'the second CTM never bound its TCP port');
  assert.equal(fs.existsSync(path.join(dataDir, LOCK_NAME)), true, 'the holder still owns the lock');
});

test('case 2: after a SIGKILL leaves a stale socket AND sidecar, the next CTM reclaims and boots', async (t) => {
  const dataDir = dataDirFor('ac1a-reclaim');
  const first = await startServer({ dataDir });
  t.after(async () => { try { await first.stopNonAsserting(); } catch { /* already reaped by the SIGKILL below */ } });
  assertSidecarPresent(dataDir);

  // SIGKILL is the point: no shutdown hook runs, so BOTH files survive the holder. The sidecar names
  // a now-DEAD pid, which is exactly case 2 of the set — a leftover record must not block boot.
  process.kill(first.pid, 'SIGKILL');
  await waitForExit(first.proc);
  assert.equal(fs.existsSync(path.join(dataDir, LOCK_NAME)), true, 'SIGKILL leaves the stale socket file behind');
  assert.equal(fs.existsSync(path.join(dataDir, SIDECAR_NAME)), true, 'SIGKILL leaves the stale sidecar behind');

  const third = await startServer({ dataDir });
  t.after(async () => { try { await third.stopNonAsserting(); } catch { /* already reaped */ } });
  // startServer() resolves only once OUR child answers, so readiness is the reclaim proof.
  assert.notEqual(third.pid, first.pid);
  assert.equal(fs.existsSync(path.join(dataDir, LOCK_NAME)), true, 'the third CTM holds the reclaimed lock');
  assertSidecarPresent(dataDir);
  const republished = JSON.parse(fs.readFileSync(path.join(dataDir, SIDECAR_NAME), 'utf8'));
  assert.equal(republished.pid, third.pid, 'the reclaimed lock republishes the sidecar under the NEW holder pid');
});

test('case 1: a CTM boots behind an outgoing holder that released FIRST, though that holder is still alive', async (t) => {
  const dataDir = dataDirFor('r4-planned-restart');
  // The OUTGOING holder is THIS test process: bind the lock, then run the teardown's first act. Its
  // pid stays alive for the whole test, so the boot below can only succeed because the record went
  // first — the property the exit-42 teardown needs (a caller edit in the golive preflight part is a
  // separate, permission-blocked line).
  const outgoing = await instanceLock.acquireInstanceLock({ dataDir });
  t.after(async () => { try { await outgoing.release(); } catch { /* already released below */ } });
  assertSidecarPresent(dataDir);
  assert.equal(instanceLock.syncInstanceLockedHolder(dataDir).locked, true, 'the outgoing holder is visible while armed');

  await outgoing.release();
  assert.equal(
    instanceLock.syncInstanceLockedHolder(dataDir).locked,
    false,
    'the outgoing holder stopped vouching before it exited; its pid is still alive',
  );

  const next = await startServer({ dataDir });
  t.after(async () => { try { await next.stopNonAsserting(); } catch { /* already reaped */ } });
  // startServer() resolves only once OUR child answers, so readiness is the boot proof.
  assert.equal(fs.existsSync(path.join(dataDir, LOCK_NAME)), true, 'the new CTM holds the lock');
  const republished = JSON.parse(fs.readFileSync(path.join(dataDir, SIDECAR_NAME), 'utf8'));
  assert.equal(republished.pid, next.pid, 'the sidecar now names the new holder');
  assert.notEqual(republished.pid, process.pid, 'the still-alive outgoing holder no longer owns the record');
});

//  Case 1 (cont.): if a 75 DOES happen in the respawn window, the manager retries. Both service
// definitions restart on a non-zero exit and 75 (EX_TEMPFAIL) is non-zero; the templates are the
// source of every rendered unit, so this guards the rendered restart contract.
test('case 1 (cont.): both service managers restart CTM on the non-zero exit that a 75 is', async () => {
  assert.equal(instanceLock.INSTANCE_LOCK_EXIT, 75, 'the refusal is EX_TEMPFAIL (75), never 0');
  assert.notEqual(instanceLock.INSTANCE_LOCK_EXIT, 0, 'a zero exit would be a clean stop the managers do NOT restart');
  const serviceUnitSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'installer', 'lib', 'service-unit.js'), 'utf8');
  assert.match(serviceUnitSrc, /'Restart=on-failure'/, 'systemd: any non-zero exit (incl. 75) is restarted after RestartSec');
  assert.match(serviceUnitSrc, /'RestartSec=5'/, 'systemd: the retry is 5 s later, not immediate');
  assert.match(serviceUnitSrc, /<key>SuccessfulExit<\/key>[\s\S]{0,48}<false\/>/, 'launchd: KeepAlive restarts on any non-zero exit (incl. 75)');
});

test('a CTM with its own data dir on the holder primary port exits 75, starts no LAN listener, and ledgers the boot', async (t) => {
  const holderDir = dataDirFor('ac1c-holder');
  const holder = await startServer({ dataDir: holderDir });
  t.after(async () => { try { await holder.stopNonAsserting(); } catch { /* already gone */ } });

  // B's OWN data dir (so its instance lock succeeds) but A's primary port (so the bind is foreign).
  const secondDir = dataDirFor('ac1c-second');
  const second = spawnCtm({ dataDir: secondDir, port: holder.port });
  const exit = await waitForExit(second.proc);

  assert.equal(exit.code, 75, `the second CTM exits EX_TEMPFAIL; log:\n${second.getLog()}`);
  assert.match(
    second.getLog(),
    new RegExp(`\\[startup\\] primary port ${holder.port} is held by a foreign process`),
    'the foreign holder is named',
  );
  assert.doesNotMatch(second.getLog(), /\[lan-listener\]/, 'the LAN listener is never started on a failed primary bind');

  const bootRows = readLedgerRows(second.ledgerPath).filter((row) => row.method === 'boot');
  assert.equal(bootRows.length, 1, `exactly one boot row was written to ${second.ledgerPath}`);
  // Known limitation: lib/restart-ledger.js appendBootRow rebuilds `startedBecause` from a
  // whitelist that omits `blockedBy`, so the row carries the boot but not `blockedBy.port` until
  // that file is changed (out of scope for this file).
  assert.equal(bootRows[0].startedBecause.kind, 'unknown');
});

// Moved here from tests/instance-lock.test.js: a raw `server.listen(lockPath)` is a real
// Unix-socket bind, which the tier classifier reads as `binds-real-port-listen` (e2e signal). The
// probe's "a live holder that answers garbage is still LIVE, never reclaimed" rule is worth a real
// socket rather than a fake net.
test('a live holder that answers a non-JSON line is never reclaimed as stale', async (t) => {
  const dataDir = dataDirFor('ac1a-garbage');
  const lockPath = path.join(dataDir, LOCK_NAME);
  const holder = net.createServer((socket) => { socket.on('error', () => {}); socket.end('not json\n'); });
  await new Promise((resolve, reject) => { holder.once('error', reject); holder.listen(lockPath, resolve); });
  t.after(() => new Promise((resolve) => holder.close(resolve)));

  const lock = await instanceLock.acquireInstanceLock({ dataDir });
  assert.equal(lock.ok, false);
  assert.equal(lock.code, 'instance_locked', 'a live socket is a live holder even when unparseable');
  assert.equal(lock.holderPid, undefined, 'an unparseable holder is live but unnamed');
});
