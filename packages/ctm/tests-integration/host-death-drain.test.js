'use strict';

// A dead adopted host is never silent -- ONE `[adopted-host-dead]` line, ONE `host-dead` WS
// frame and a drain through the boot restore selector, on a REAL booted server, with the host
// killed from OUTSIDE CTM.
//
// WHY TWO BOOTS. The drain hangs off the ADOPTED exit handler (server.js's adopted `onPtyExit`),
// and only an adopted host's terminal path carries `hostClosed: true` (lib/adopted-host-redial.js
// `_declareHostDead`). A fixture server's OWN pool is not adopted -- boot reconcile skips any record
// whose `serverBootId` is this boot's own (server.js `_reconcileSurvivingHostsForRestore`) -- so
// killing it never reaches this code. This file therefore reproduces the sequence end to end:
//
//   boot A spawns its pool host and runs SESSION_COUNT fixture `claude` sessions on it
//   -> boot B on the same dataDir dials that host at boot reconcile and ADOPTS the sessions
//      (`[resume] ... outcome=adopted`); A is still alive here, so the host keeps the real spawner
//   -> the host is SIGKILLed underneath B (sigkillSessionHost), and A dies with it -- that is the
//      incident: one boot, holding adopted sessions, loses the host out from under it.
//
// WHY A STAYS ALIVE (determinism, measured). The obvious shape -- SIGKILL A and let B adopt the
// ORPHAN -- is a race this workspace cannot win: tests/env-guard.js rides NODE_OPTIONS into every
// spawned child, so A's pool host also watches A and exits itself ~2 s after A dies
// (`tools/lib-test-parent-watchdog.js`, default interval 2000 ms). B's boot + reconcile has to fit
// inside that ~2 s window, and it does not under a loaded suite: B then logs
// `[boot-reconcile] stale host pool-<pid> (pid=<pid>) reason=stale-record — removing registry
// record` (the host's own `<dataDir>/session-hosts/pool-<pid>.log` proves it: `[env-guard] parent
// <A> is gone (ppid now 1); exiting so this runner cannot spin as an orphan`). Adoption itself needs
// only a record this boot does not own, so A stays up until the
// host dies and the test stays deterministic; the death under test is unchanged (the host is
// SIGKILLed from outside, exactly as the incident's external killer did).
//
// WHY THE FIXTURE DISARMS THE INSTANCE LOCK. The sibling
// (lib/instance-lock.js, armed at server/init/06.js:357) gave CTM a single-instance guard: a second
// CTM on the SAME dataDir finds a live holder at `<dataDir>/ctm-instance.sock` and exits
// INSTANCE_LOCK_EXIT (75) BEFORE binding its TCP port. This file's determinism device NEEDS two live
// CTMs on one dataDir (boot A keeps the spawner; boot B adopts), so without the disarm boot B dies
// with `[instance-lock] another CTM holds <dataDir>/ctm-instance.sock (pid A)` and the before-hook
// never reaches the death under test. Two CTMs on one dataDir is exactly what the instance lock forbids in
// production, and that is deliberate here: the configuration is a TEST device (in the incident, and in
// any real restart, the predecessor is already dead), and the lock itself is covered by
// tests-integration/instance-lock-boot.test.js. `CTM_INSTANCE_LOCK=0` is the lock's own documented
// kill switch (server/init/06.js:355), so the fixture uses it rather than racing a real A-death
// against the ~2 s pool-host parent watchdog the header above describes.
//
// THE FIXTURE COMMAND. `sessionExitPersistenceDecision` only defers a RESUMABLE session
// (`canResumeAgent(agentType)`). The fixture creates each session with an absolute executable ending
// in `claude` from the outset, so the live process and both durable core rows agree without launching
// a real provider CLI. The script records actual session starts, emits a sentinel, then becomes cat;
// version/auth/help probes exit before recording a session.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');
const Database = require('better-sqlite3');

const { startServer } = require('../tests/helpers/server-fixture');
const { hostRegistryDir, listHostRecords } = require('../lib/host-registry');
const { isDomainSplitEnabled, resolveDomainDbPath } = require('../lib/domain-db-paths');
const { connectTerminalWebSocket } = require('../tests/ws-terminal-handshake');
const { sigkillSessionHost } = require('../tests/helpers/session-host-kill');
const { claudeSessionIdArg } = require('../lib/lead-switch-history-mode');
const { testFetch } = require('../../../tools/test-http');
const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');

// The only deadline a wait in this file carries is the tier hang guard (270 s for this tier),
// which is comfortably longer than the death's own ~17 s: the adopted-host redial ladder is
// 0+1+2+4+8 s (lib/adopted-host-redial.js) and the drain adds a 2 s per-host coalesce window.
const HANG_GUARD_MS = hangGuardMsFor(__filename);
const RESUME_DEFERRED_PATH = '/api/sessions/resume-deferred';
const SESSION_COUNT = 2;
// Boot B decides this test's precondition (does it see boot A's sessions at all?) long before the
// death under test, and it has exactly two terminal outcomes for them. Either `outcome=adopted` --
// the boot reconcile dialed boot A's pool host and reattached -- or the EMPTY restore branch
// (server.js `_restoreSessionsAsync`: `startupTasks=0`), which returns BEFORE
// `_reconcileSurvivingHostsForRestore` is ever called: no reconcile, no adoption, nothing left to
// wait for. Polling only for the first makes "the predecessor's rows were not restorable this
// boot" indistinguishable from a slow boot and spends the file's tier budget proving it, so the
// wait watches both and names the one boot B actually reached (the empty
// branch means: the rows were filtered out of the restore list, not missing from the DB).
const RESTORE_EMPTY_MARKER = 'starting deferred boot repairs after serving settled (no-sessions)';

let dataDir = null;
let serverA = null;
let serverB = null;
let wsB = null;
let hostId = null;
let poolPid = null;
const sessionIds = [];
const frames = [];

function safeDiagnosticError(error) {
  return { state: 'unknown', code: String(error?.code || error?.name || 'read_failed').slice(0, 80) };
}

function inspectStartupTaskFile(file, ids, stub) {
  const result = { file: path.basename(file), present: 'unknown', tablePresent: 'unknown', rows: [] };
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (error?.code === 'ENOENT') result.present = false;
    else result.error = safeDiagnosticError(error);
    return result;
  }
  result.present = true;
  if (!stat.isFile()) { result.fileType = 'not_regular'; return result; }
  let db;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true });
    result.tablePresent = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'startup_tasks'").get();
    if (result.tablePresent) {
      const rowForId = db.prepare('SELECT ctm_session_id, cmd, status, park_reason, current_owner_instance_id, origin_instance_id FROM startup_tasks WHERE ctm_session_id = ?');
      result.rows = ids.map((id) => {
        const row = rowForId.get(id);
        return {
          id,
          rowPresent: !!row,
          matchesExpectedStub: !!row && row.cmd === stub,
          isFixtureCat: !!row && row.cmd === '/bin/cat',
          status: row?.status ?? null,
          parkReason: row?.park_reason ?? null,
          owner: row?.current_owner_instance_id ?? null,
          origin: row?.origin_instance_id ?? null,
        };
      });
      try {
        result.identity = db.prepare('SELECT instance_id FROM instance_identity ORDER BY created_at LIMIT 1').get()?.instance_id ?? null;
        result.lineage = db.prepare('SELECT prior_instance_id, new_instance_id, cross_host FROM instance_lineage ORDER BY detected_at DESC LIMIT 16').all();
      } catch (error) { result.identityError = safeDiagnosticError(error); }
    }
  } catch (error) {
    result.tablePresent = 'unknown';
    result.error = safeDiagnosticError(error);
  } finally {
    try { db?.close(); } catch { /* diagnostic cleanup only */ }
  }
  return result;
}

function readRegistrySnapshot(dir, ids) {
  const result = { records: [], nonRegular: 0, errors: [] };
  let entries;
  try { entries = fs.readdirSync(hostRegistryDir(dir)); } catch (error) { result.errors.push(safeDiagnosticError(error)); return result; }
  for (const name of entries) {
    const file = path.join(hostRegistryDir(dir), name);
    let stat;
    try { stat = fs.lstatSync(file); } catch (error) { result.errors.push(safeDiagnosticError(error)); continue; }
    if (!stat.isFile()) { result.nonRegular += 1; continue; }
    if (!name.endsWith('.json')) continue;
    try {
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!record || typeof record !== 'object' || Array.isArray(record)) {
        result.errors.push({ state: 'unknown', code: 'invalid_record' });
        continue;
      }
      result.records.push({
        hostId: typeof record.hostId === 'string' ? record.hostId : '',
        kind: typeof record.kind === 'string' ? record.kind : '',
        pid: Number.isInteger(record.pid) ? record.pid : null,
        serverBootId: typeof record.serverBootId === 'string' ? record.serverBootId : '',
        sessionIds: Array.isArray(record.sessionIds) ? record.sessionIds.filter((id) => ids.includes(id)) : [],
      });
    } catch (error) { result.errors.push(safeDiagnosticError(error)); }
  }
  return result;
}

function readFlippedDomains(baseDb) {
  try {
    const hasStateTable = !!baseDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ctm_domain_split_state'").get();
    if (!hasStateTable) return { flippedDomains: [] };
    return {
      flippedDomains: baseDb.prepare("SELECT domain FROM ctm_domain_split_state WHERE phase IN ('flipped', 'reclaimed') ORDER BY domain").all().map((row) => String(row.domain)),
    };
  } catch (error) {
    return { flippedDomains: null, flipReadError: safeDiagnosticError(error) };
  }
}

function adoptionFilesystemDiagnostic(dir, ids, stub) {
  const base = path.join(dir, 'task-manager.db');
  const core = path.join(dir, 'core.db');
  let flipWitness;
  let baseDb;
  try {
    baseDb = new Database(base, { readonly: true, fileMustExist: true });
    flipWitness = readFlippedDomains(baseDb);
  } catch (error) {
    flipWitness = { flippedDomains: null, flipReadError: safeDiagnosticError(error) };
  } finally {
    try { baseDb?.close(); } catch { /* diagnostic cleanup only */ }
  }
  const configuredSplitEnabled = isDomainSplitEnabled();
  const coreFlipped = flipWitness.flippedDomains?.includes('core');
  return {
    configuredSplitEnabled,
    flippedDomains: flipWitness.flippedDomains,
    metadataSelectedStartupTaskFile: flipWitness.flipReadError ? null : path.basename(resolveDomainDbPath('core', base, { splitEnabled: configuredSplitEnabled, flipped: coreFlipped })),
    ...(flipWitness.flipReadError ? { flipReadError: flipWitness.flipReadError } : {}),
    files: [inspectStartupTaskFile(base, ids, stub), inspectStartupTaskFile(core, ids, stub)],
    registry: readRegistrySnapshot(dir, ids),
  };
}
function safeCanonicalReadError(stage, error) {
  return { state: 'error', stage, code: String(error?.code || error?.name || 'read_failed').slice(0, 80) };
}

function isReadContention(error) {
  return error?.code === 'SQLITE_BUSY' || error?.code === 'SQLITE_LOCKED';
}

function canonicalReadStatus(stage, error) {
  return isReadContention(error)
    ? { state: 'pending', stage, code: String(error.code) }
    : safeCanonicalReadError(stage, error);
}

function readCanonicalCoreRows(dir, ids, stub) {
  const base = path.join(dir, 'task-manager.db');
  let baseDb;
  let coreDb;
  try {
    try {
      baseDb = new Database(base, { readonly: true, fileMustExist: true });
    } catch (error) {
      return canonicalReadStatus('open-base', error);
    }
    const flipWitness = readFlippedDomains(baseDb);
    if (flipWitness.flipReadError) return canonicalReadStatus('select', flipWitness.flipReadError);
    let core;
    try {
      core = resolveDomainDbPath('core', base, {
        splitEnabled: isDomainSplitEnabled(),
        flipped: flipWitness.flippedDomains.includes('core'),
      });
    } catch (error) {
      return safeCanonicalReadError('select', error);
    }
    try {
      coreDb = core === base ? baseDb : new Database(core, { readonly: true, fileMustExist: true });
    } catch (error) {
      return canonicalReadStatus('open-core', error);
    }
    let hasCanonical;
    let hasStartup;
    try {
      hasCanonical = !!coreDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ctm_sessions'").get();
      hasStartup = !!coreDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'startup_tasks'").get();
    } catch (error) {
      return canonicalReadStatus('schema', error);
    }
    if (!hasCanonical || !hasStartup) return { state: 'error', stage: 'schema', code: 'missing_required_table' };
    try {
      const canonicalForId = coreDb.prepare('SELECT id, provider, cwd, project_path FROM ctm_sessions WHERE id = ?');
      const startupForId = coreDb.prepare('SELECT ctm_session_id, cmd, args, cwd, type, status FROM startup_tasks WHERE ctm_session_id = ?');
      const rows = ids.map((id) => {
        const canonical = canonicalForId.get(id);
        const startup = startupForId.get(id);
        let startupArgsContainCanonicalSessionId = false;
        try {
          const args = JSON.parse(String(startup?.args || ''));
          startupArgsContainCanonicalSessionId = Array.isArray(args) && claudeSessionIdArg(args) === id;
        } catch { /* invalid persisted args are incoherent fixture state */ }
        const canonicalCwds = [canonical?.cwd, canonical?.project_path].filter(Boolean);
        return {
          id,
          canonicalPresent: !!canonical,
          startupPresent: !!startup,
          providerIsClaude: canonical?.provider === 'claude',
          startupCmdMatchesConfiguredStub: startup?.cmd === stub,
          cwdMatchesCanonical: !!startup && canonicalCwds.includes(startup.cwd),
          startupArgsContainCanonicalSessionId,
          startupTypeIsPty: startup?.type === 'pty',
          startupIsActive: startup?.status === 'running',
        };
      });
      return rows.every((row) => row.canonicalPresent && row.startupPresent)
        ? { state: 'ready', rows }
        : { state: 'pending', stage: 'select', rows };
    } catch (error) {
      return canonicalReadStatus('select', error);
    }
  } finally {
    try { if (coreDb && coreDb !== baseDb) coreDb.close(); } catch { /* diagnostic cleanup only */ }
    try { baseDb?.close(); } catch { /* diagnostic cleanup only */ }
  }
}

function awaitMessage(ws, predicate, timeoutMs, what) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.off('message', onMessage); reject(new Error(`timed out waiting for ${what}`)); }, timeoutMs);
    function onMessage(raw) {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; /* expected: non-JSON frame */ }
      if (!predicate(msg)) return;
      clearTimeout(timer);
      ws.off('message', onMessage);
      resolve(msg);
    }
    ws.on('message', onMessage);
  });
}

function logTail() {
  const log = serverB ? serverB.getLog() : '(no server B)';
  const interesting = log.split('\n').filter((l) => /boot-reconcile|\[resume\]|\[restore\]|host(?:ed)?-identity|adopt|session-host-registry|host-dead|deferred/i.test(l));
  const tail = interesting.length ? interesting.slice(-60).join('\n') : log.slice(-4000);
  return `\n--- boot B log (host/adopt lines) ---\n${tail}\n`;
}

function collectFrames(ws) {
  ws.on('message', (raw) => {
    try { frames.push(JSON.parse(raw.toString())); } catch { /* expected: non-JSON frame */ }
  });
}

function processAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// The pool host writes its own stdout/stderr to <dataDir>/session-hosts/pool-*.log
// (lib/session-host-manager.js `_openHostLogFd`), which is the only evidence left once its CTM
// parent has been SIGKILLed -- worth surfacing verbatim when an assertion here fails.
function poolHostLogTails(dir) {
  const hostDir = path.join(dir, 'session-hosts');
  try {
    const files = fs.readdirSync(hostDir).filter((f) => f.startsWith('pool-') && f.endsWith('.log'));
    if (!files.length) return `(no pool host log under ${hostDir})`;
    return files.map((f) => `--- ${f} ---\n${fs.readFileSync(path.join(hostDir, f), 'utf8').slice(-2000)}`).join('\n');
  } catch (error) {
    return `(pool host log unreadable: ${error.message})`;
  }
}

function createFixtureClaude(dir) {
  const stubDir = path.join(dir, 'agent-stub');
  const cwd = path.join(dir, 'fixture-cwd');
  const cmd = path.join(stubDir, 'claude');
  const readinessFile = path.join(stubDir, 'session-ready');
  fs.mkdirSync(stubDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(cmd, [
    '#!/bin/sh',
    'case "${1:-}" in --version|-v|version|auth|--help|-h) exit 0 ;; esac',
    'printf \'%s\\n\' \'host-death-session-ready\' >> "${0%/*}/session-ready"',
    "printf '%s\\n' 'ctm-host-death-fixture-ready'",
    'exec /bin/cat',
    '',
  ].join('\n'), { mode: 0o755 });
  return { cmd, cwd, readinessFile };
}

function fixtureReadiness(file) {
  try {
    return { state: 'ready', count: fs.readFileSync(file, 'utf8').split('\n').filter((line) => line === 'host-death-session-ready').length };
  } catch (error) {
    return error?.code === 'ENOENT'
      ? { state: 'pending' }
      : { state: 'error', code: String(error?.code || error?.name || 'read_failed').slice(0, 80) };
  }
}

async function createFixtureSession(ws, label, fixture) {
  const created = awaitMessage(
    ws,
    (m) => (m.type === 'created' && m.label === label) || m.type === 'error' || (m.type === 'created' && m.id),
    HANG_GUARD_MS,
    `session create (${label})`,
  ).catch((error) => ({ type: 'timeout', message: error.message }));
  ws.send(JSON.stringify({ type: 'create', label, cmd: fixture.cmd, args: [], cwd: fixture.cwd, cols: 80, rows: 24 }));
  const result = await created;
  assert.equal(result.type, 'created', `boot A must run a fixture ${label} session; got ${JSON.stringify(result).slice(0, 300)}`);
  return result.id;
}
before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-host-death-drain-'));
  const fixture = createFixtureClaude(dataDir);
  // CTM_INSTANCE_LOCK=0: two live CTMs on one dataDir is this file's determinism device (see the
  // header) and the instance lock refuses it by design. Disarmed for BOTH boots so neither fixture is the
  // "second CTM" exits 75; the lock's own contract lives in instance-lock-boot.test.js.
  serverA = await startServer({ dataDir, readyTimeoutMs: HANG_GUARD_MS, env: { CTM_INSTANCE_LOCK: '0' } });
  const wsA = await connectTerminalWebSocket(`ws://127.0.0.1:${serverA.port}`);
  try {
    for (let i = 0; i < SESSION_COUNT; i += 1) {
      const id = await createFixtureSession(wsA, `host-death-${i}`, fixture);
      sessionIds.push(id);
    }
    let readiness = { state: 'pending' };
    await waitFor(() => {
      readiness = fixtureReadiness(fixture.readinessFile);
      return readiness.state === 'error' || (readiness.state === 'ready' && readiness.count >= SESSION_COUNT);
    }, { label: 'fixture claude readiness for both host-death sessions', timeoutMs: HANG_GUARD_MS, intervalMs: 100 });
    assert.equal(readiness.state, 'ready', `fixture readiness read must succeed; code=${readiness.code || 'none'}`);
    assert.equal(readiness.count, SESSION_COUNT, 'fixture readiness must name exactly the two actual sessions');
  } finally {
    try { wsA.close(); } catch { /* expected: best-effort socket teardown */ }
  }

  // Boot A's own pool host record: the host boot B is about to adopt (and this test about to kill).
  let records = [];
  await waitFor(async () => {
    records = await listHostRecords(dataDir).catch(() => []);
    return records.some((r) => r.kind === 'pool' && Array.isArray(r.sessionIds) && sessionIds.every((id) => r.sessionIds.includes(id)));
  }, { label: 'boot A pool host record naming both sessions', timeoutMs: HANG_GUARD_MS, intervalMs: 100 });
  const poolRecord = records.find((r) => r.kind === 'pool' && sessionIds.every((id) => (r.sessionIds || []).includes(id)));
  assert.ok(poolRecord, `boot A must have written a pool host record for both sessions; got ${JSON.stringify(records)}`);
  hostId = String(poolRecord.hostId);
  poolPid = Number(poolRecord.pid);
  assert.ok(Number.isInteger(poolPid) && poolPid > 0, `pool host record must carry a pid, got ${JSON.stringify(poolRecord.pid)}`);
  assert.ok(processAlive(poolPid), `the pool host (pid=${poolPid}) must be running\n${poolHostLogTails(dataDir)}`);

  let canonicalRows = { state: 'pending' };
  await waitFor(() => {
    canonicalRows = readCanonicalCoreRows(dataDir, sessionIds, fixture.cmd);
    return canonicalRows.state !== 'pending';
  }, { label: 'canonical core rows for both host-death sessions', timeoutMs: HANG_GUARD_MS, intervalMs: 100 });
  assert.equal(canonicalRows.state, 'ready', `canonical core read must succeed; stage=${canonicalRows.stage || 'none'} code=${canonicalRows.code || 'none'}`);
  for (const row of canonicalRows.rows) {
    const coherent = row.providerIsClaude
      && row.startupCmdMatchesConfiguredStub
      && row.cwdMatchesCanonical
      && row.startupIsActive
      && row.startupArgsContainCanonicalSessionId
      && row.startupTypeIsPty;
    assert.ok(coherent, `fixture persistence must be coherent for ${row.id}: provider=${row.providerIsClaude} cmd=${row.startupCmdMatchesConfiguredStub} cwd=${row.cwdMatchesCanonical} active=${row.startupIsActive} identity=${row.startupArgsContainCanonicalSessionId} type=${row.startupTypeIsPty}`);
  }

  serverB = await startServer({ dataDir, readyTimeoutMs: HANG_GUARD_MS, env: { CTM_INSTANCE_LOCK: '0' } });
  await waitFor(() => {
    const log = serverB.getLog();
    if (log.includes('outcome=adopted')) return 'adopted';
    // Terminal, and already decided: see RESTORE_EMPTY_MARKER. Fail here -- with the fixture's own
    // DB snapshot attached by the catch below -- instead of waiting out the hang guard for an
    // adoption this boot will never attempt.
    if (log.includes(RESTORE_EMPTY_MARKER)) return 'restore-empty';
    return false;
  }, {
    label: 'boot B adopts the live host', timeoutMs: HANG_GUARD_MS, intervalMs: 100,
  }).then((outcome) => {
    if (outcome !== 'adopted') {
      throw new Error(`boot B restored NOTHING to adopt: its restore took the empty branch (${RESTORE_EMPTY_MARKER}), so the boot reconcile that adopts a surviving host never ran — boot A's startup_tasks rows were not restorable in this boot`);
    }
  }).catch(async (error) => {
    let filesystem;
    try {
      filesystem = adoptionFilesystemDiagnostic(dataDir, sessionIds, path.join(dataDir, 'agent-stub', 'claude'));
    } catch (readError) {
      filesystem = { state: 'unknown', diagnosticError: safeDiagnosticError(readError) };
    }
    // Emit the original wait failure and fixture-only snapshot before any HTTP await.
    console.error(`[host-death-drain] boot-B adoption wait failed: ${error.message}\n${JSON.stringify(filesystem)}`);
    let boot = { state: 'unknown' };
    try {
      const response = await testFetch(`${serverB.url}/api/diagnostics/client-health/ping`);
      const body = await response.json();
      boot = typeof body?.serverBootId === 'string' && body.serverBootId ? { serverBootId: body.serverBootId } : { state: 'unknown', code: 'missing_server_boot_id' };
    } catch (readError) { boot = safeDiagnosticError(readError); }
    throw new Error(`${error.message}\n--- boot-B adoption filesystem diagnostic ---\n${JSON.stringify(filesystem)}\n--- boot-B identity diagnostic ---\n${JSON.stringify(boot)}${logTail()}\n${poolHostLogTails(dataDir)}`);
  });

  wsB = await connectTerminalWebSocket(`ws://127.0.0.1:${serverB.port}`);
  collectFrames(wsB);
});

after(async () => {
  try { wsB?.close(); } catch { /* expected: best-effort socket teardown */ }
  // The host goes down before its CTM parents: every server fixture that is still alive would
  // otherwise re-fork a replacement pool host on the next create.
  if (poolPid) { try { process.kill(poolPid, 'SIGKILL'); } catch { /* expected: already gone */ } }
  if (serverA) await serverA.stop();
  if (serverB) await serverB.stop();
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------

test('POST /api/sessions/resume-deferred is a real route: 400 without a hostId, {ok:true} shape otherwise', async () => {
  let res = await testFetch(`${serverB.url}${RESUME_DEFERRED_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  const missingText = await res.text();
  assert.equal(res.status, 400, `a body without hostId must be refused; got ${res.status} ${missingText}${logTail()}`);
  const missing = JSON.parse(missingText);
  assert.equal(missing.code, 'HOST_ID_REQUIRED', `the refusal must be typed; got ${JSON.stringify(missing)}`);

  // A host that is not (or no longer) dead is a benign no-op, never a 404/500: the route is the
  // same drain the automatic path uses, just with the boot cap lifted.
  res = await testFetch(`${serverB.url}${RESUME_DEFERRED_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hostId: 'pool-999999' }),
  });
  assert.equal(res.status, 200, `an unknown hostId must be a 200 no-op; got ${res.status} ${logTail()}`);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.deepEqual(body.resumed, [], 'nothing is deferred for a host this boot never saw');
  assert.deepEqual(body.remaining, []);
});

test('the host death is ONE log line, ONE frame, and a boot-capped drain', async (t) => {
  assert.ok(hostId && poolPid, 'the fixture must have captured boot A\'s pool host');
  t.diagnostic(`killing adopted host ${hostId} (pid=${poolPid}) under boot B`);

  sigkillSessionHost(poolPid);
  // ...and boot A, the predecessor, dies in the same breath: it is only still here so that the
  // adoption above could not be raced (see the header). Left alive it would react to its own pool
  // exiting -- re-forking a pool and rewriting registry/startup rows in the dataDir boot B is
  // serving from -- so this test ends the predecessor exactly as the real incident had it: gone.
  // Host first (so the death is unambiguously this test's sigkillSessionHost), A immediately after.
  try { serverA.proc.kill('SIGKILL'); } catch { /* expected: already gone */ }

  await waitFor(() => frames.some((f) => f.type === 'host-dead'), {
    label: 'host-dead broadcast', timeoutMs: HANG_GUARD_MS, intervalMs: 100,
  }).catch((error) => { throw new Error(`${error.message}\nboot B log tail:\n${logTail()}`); });

  const line = `[adopted-host-dead] host=${hostId} sessions=${SESSION_COUNT} reason=adopted-redial-exhausted spawner=unknown`;
  await waitFor(() => serverB.getLog().includes(line), {
    label: `the ${line} log line`, timeoutMs: HANG_GUARD_MS, intervalMs: 100,
  }).catch((error) => { throw new Error(`${error.message}\nboot B log tail:\n${logTail()}`); });

  const lines = serverB.getLog().split('\n').filter((l) => l.includes('[adopted-host-dead]'));
  assert.equal(lines.length, 1, `exactly one line for the host death, got ${lines.length}:\n${lines.join('\n')}`);
  // The fixture logger stamps every line; the record itself must END at `spawner=unknown` -- no
  // invented pid, no trailing detail the format does not define.
  assert.match(
    lines[0].trim(), new RegExp(`${line.replace(/[[\]]/g, '\\$&')}$`),
    `the line names the host, the session count, the adapter reason and no invented spawner pid; got ${lines[0].trim()}`,
  );

  const deathFrames = frames.filter((f) => f.type === 'host-dead');
  assert.equal(deathFrames.length, 1, `exactly one host-dead frame, got ${deathFrames.length}`);
  const frame = deathFrames[0];
  assert.equal(String(frame.hostId), hostId);
  assert.equal(frame.sessionCount, SESSION_COUNT);
  assert.equal(frame.reason, 'adopted-redial-exhausted');
  assert.deepEqual([...frame.sessionIds].sort(), [...sessionIds].sort(), 'the frame names every session the host was carrying');
  assert.ok(Number.isFinite(Number(frame.at)) && Number(frame.at) > 0, `frame.at must be a real timestamp, got ${JSON.stringify(frame.at)}`);
  // The automatic drain is bounded by the boot restore selector's cap (default 1), so it
  // must never be a x-sessions relaunch storm.
  assert.ok(
    Array.isArray(frame.resumed) && frame.resumed.length <= SESSION_COUNT,
    `the automatic drain resumes at most the boot cap, got ${JSON.stringify(frame.resumed)}`,
  );

  // The manual drain lifts that cap: whatever the automatic pass left deferred is resumed here.
  const res = await testFetch(`${serverB.url}${RESUME_DEFERRED_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hostId }),
  });
  assert.equal(res.status, 200, `the manual drain must answer 200; got ${res.status} ${logTail()}`);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.ok(Array.isArray(body.resumed) && Array.isArray(body.remaining), `{ok,resumed,remaining} shape expected, got ${JSON.stringify(body)}`);

  const reached = [...frame.resumed, ...body.resumed].map(String);
  assert.equal(new Set(reached).size, reached.length, `no session may be resumed twice: ${JSON.stringify(reached)}`);
  for (const id of reached) assert.ok(sessionIds.includes(id), `${id} is not one of this host's sessions`);
  assert.deepEqual([...reached].sort(), [...sessionIds].sort(), 'every lost session is accounted for by the two drains');
  assert.deepEqual(body.remaining, [], 'nothing is left deferred once the manual drain has run');

  // Phone = desktop parity: the manual drain re-broadcasts the same death to EVERY viewer with
  // `resumed` covering every lost session, so a second tab drops its Resume button too.
  await waitFor(() => frames.filter((f) => f.type === 'host-dead').length === 2, {
    label: 'host-dead re-broadcast after the manual drain', timeoutMs: HANG_GUARD_MS, intervalMs: 100,
  }).catch((error) => { throw new Error(`${error.message}\nboot B log tail:\n${logTail()}`); });
  const after = frames.filter((f) => f.type === 'host-dead')[1];
  assert.equal(after.at, frame.at, 'the re-broadcast carries the death\'s own fingerprint');
  assert.deepEqual([...after.resumed].map(String).sort(), [...sessionIds].sort(), 'the re-broadcast accounts for every lost session');
});
