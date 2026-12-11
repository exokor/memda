'use strict';

// The shared harness for the
// dev-instance kill/restart test. It spawns a THROWAWAY CTM child on a leased port (never 3456/3457,
// never a primary; H-3 -- no Math.random() port) and hands the test the primitives the six steps need:
// boot it, observe it EXIT (SIGKILL or a graceful exit-42 restart), restart it on the SAME data dir,
// and read its restart ledger.
//
// WHY A DIRECT SPAWN, NOT startServer(). tests/helpers/server-fixture.js#startServer()'s contract is
// "wait until this child is READY"; every step here must instead observe a child that is GONE (a
// SIGKILL, or the exit-42 a restart writes) and then boot a successor on the same data dir and port.
// This is the same choice the committed instance-lock-boot test made
// (packages/ctm/tests-integration/instance-lock-boot.test.js#spawnCtm / #childEnv / #waitForExit); this
// file reuses those helpers verbatim so a third launcher is never invented. Ports are still leased
// through the one sanctioned picker (`pickPortNumber`), and every wait goes through `tools/wait-for.js`
// (never a local sleep literal, test-timing TM-1/TM-5).

const { spawn } = require('node:child_process');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { waitFor } = require('../../../../tools/wait-for');
const { pickPortNumber, SESSION_CREDENTIAL_ENV_KEYS, SESSION_AMBIENT_ENV_KEYS } = require('../../tests/helpers/server-fixture');
const { providerCredentialEnvKeys } = require('../../../../tools/lib-test-env');
const { CURRENT: BRAND } = require('create-memda/lib/brand');

const SERVER_JS_PATH = path.join(__dirname, '..', '..', 'server.js');
// THIS checkout's `packages/agent` — the working directory `spawnMemda`
// (lib/memda-supervisor.js:2036-2102, `cwd: memdaDir()`) runs a supervised Memda daemon from, and the
// one fact that proves a candidate pid is THIS checkout's daemon rather than a foreign instance's.
// `__dirname` is `packages/ctm/tests-e2e/helpers`, so the checkout's `packages` root is THREE levels up
// (helpers -> tests-e2e -> ctm -> packages); the earlier two-level form resolved to the
// non-existent `<checkout>/packages/ctm/agent`, so the identity proof below never matched and
// `stopMemdaDaemon` returned without signalling — the leak this file's teardown exists to prevent.
const AGENT_DIR = path.resolve(__dirname, '..', '..', '..', 'agent');
const FIXTURE_AGENTS_DIR = path.join(__dirname, '..', '..', 'tests', 'fixtures', 'resume-agents');
// The committed fake Memda the render suite already drives (tests/rendering/helpers/dev-server.js
// spawns this same file). It is the ONE responder for CTM's coding catalog, so a lane's model resolves
// against a TEST-OWNED catalog instead of the host's live Memda on 3457 (or `/api/models/coding-catalog`
// . An empty catalog would make `setStaffing` refuse `invalid_model`).
const FAKE_MEMDA_PATH = path.join(__dirname, '..', '..', 'tests', 'rendering', 'helpers', 'fake-memda-server.js');

// The runtime bearer every program door requires. Set on the spawned CTM
// (childEnv), the test reuses it in `apiRequest`. A fixed value, never a secret.
const CTM_TEST_TOKEN = 'lane-survival-runtime-token';

// The wire model id the fake Memda's seeded provider serves (`${provider.type}-render-fixture`,
// tests/rendering/helpers/fake-memda-server.js#modelRows). A staffing row may name it because the
// catalog really serves it, so `resolveModelOption` accepts it on the production read path.
const FAKE_CATALOG_MODEL = 'anthropic-render-fixture';
// The provider the fake Memda must be seeded with before its catalog has any row at all.
const FAKE_CATALOG_PROVIDER = { type: 'anthropic', name: 'Anthropic', model: 'claude-3-5-sonnet' };

/** A mkdtemp'd root this run owns; callers remove it in teardown. */
function makeRoot(prefix = 'ctm-lane-survival-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/**
 * Publish the shared fake provider into `<root>/fake-home/bin`, so a lane launched by the
 * production lane-launch path runs the fixture instead of a real CLI. Mirrors
 * tests/rendering/helpers/dev-server.js#_renderEnv: the ONE fixture is copied to BOTH provider names
 * (`claude` and `codex`) -- CTM classifies a session by its command name, and the fixture is
 * provider-agnostic -- never executed from the repo tree, and made executable. No source change is
 * needed; `spawnCtm` spreads `extraEnv`.
 * @returns {{ home: string, binDir: string, published: string[] }}
 */
function publishFakeProvider(root, { names = ['claude', 'codex'] } = {}) {
  const home = path.join(root, 'fake-home');
  const binDir = path.join(home, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const src = path.join(FIXTURE_AGENTS_DIR, 'claude');
  const published = [];
  for (const name of names) {
    const dest = path.join(binDir, name);
    fs.copyFileSync(src, dest);
    fs.chmodSync(dest, 0o755);
    published.push(dest);
  }
  return { home, binDir, published };
}

/**
 * The env a lane-provider child needs. The fake provider is FIRST on PATH (so the bare `claude`
 * the lane-launch spawns resolves here), the hermetic launch guard is disabled
 * (lib/hermetic-agent-launch-guard.js allows `CTM_TEST_AGENT_LAUNCH_DISABLED==='1'`), and the fixture
 * is put in `slow` mode with a short ready delay so it paints a ready frame and then HOLDS the PTY
 * open mid-turn (tests/fixtures/resume-agents/claude:1142-1155) instead of exiting 1. CTM_TOKEN is the
 * runtime bearer the program doors check (lib/runtime-goal-api.js), never a real credential.
 */
function fakeProviderEnv(binDir, overrides = {}) {
  return {
    PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}`,
    CTM_TEST_AGENT_LAUNCH_DISABLED: '1',
    CTM_TOKEN: CTM_TEST_TOKEN,
    CTM_FAKE_RESUME_MODE: 'slow',
    CTM_FAKE_RESUME_READY_AFTER_MS: '25',
    ...overrides,
  };
}

/**
 * Minimal JSON HTTP client for the spawned child's own API. `sessionId` rides `X-CTM-Session-Id`
 * (lib/api/programs/parts/02-handle-post.js#callerSessionIdOf) and the runtime bearer rides
 * `Authorization` (lib/runtime-goal-api.js). Both are required even on loopback.
 * @returns {Promise<{status:number, body:string, json:object|null}>}
 */
function apiRequest(port, method, pathname, { body = null, sessionId = '', token = CTM_TEST_TOKEN, headers = {} } = {}) {
  const http = require('node:http');
  const payload = body === null || body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: pathname,
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        ...(sessionId ? { 'X-CTM-Session-Id': sessionId } : {}),
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch { /* a non-JSON body is reported as-is */ }
        resolve({ status: res.statusCode, body: text, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function apiGet(port, pathname, opts) { return apiRequest(port, 'GET', pathname, opts); }
function apiPost(port, pathname, body, opts) { return apiRequest(port, 'POST', pathname, { ...opts, body }); }

// -------------------------------------------------------------------------------------------------
// The fake Memda (the coding-catalog responder). Same committed file the render dev-server
// spawns; a THROWAWAY child on its own leased port, never 3457.
// -------------------------------------------------------------------------------------------------

/** Fork the committed fake Memda on `port`; `getLog` mirrors `spawnCtm`'s. */
function spawnFakeMemda({ port } = {}) {
  const env = { ...process.env, MEMDA_PORT: String(port), PORT: String(port) };
  const proc = spawn(process.execPath, [FAKE_MEMDA_PATH], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  proc.stdout.on('data', (chunk) => { log += chunk.toString(); });
  proc.stderr.on('data', (chunk) => { log += chunk.toString(); });
  return { proc, pid: proc.pid, port, getLog: () => log };
}

async function waitForFakeMemda(fm) {
  await waitFor(async () => {
    if (fm.proc.exitCode !== null || fm.proc.signalCode !== null) {
      throw new Error(`fake memda ${fm.pid} exited before binding :${fm.port}\n${fm.getLog().slice(-2000)}`);
    }
    return (await probePort(fm.port)).refused === false;
  }, { label: `fake memda ${fm.pid} ready` });
  return fm.port;
}

/**
 * The fake Memda starts with NO providers, so its catalog is empty (`modelRows()` maps `state.providers`)
 * and `setStaffing` would refuse `invalid_model`. Seed one provider first — the same door the render
 * suite uses — so the catalog serves `${type}-render-fixture` rows.
 */
function seedFakeMemdaCatalog(port) {
  return apiRequest(port, 'POST', '/api/memda/setup/provider', { body: { ...FAKE_CATALOG_PROVIDER } });
}

async function stopFakeMemda(fm) {
  if (!fm || !fm.proc) return;
  if (fm.proc.exitCode === null && fm.proc.signalCode === null) {
    try { process.kill(fm.pid, 'SIGKILL'); } catch { /* already gone */ }
    await waitFor(() => fm.proc.exitCode !== null || fm.proc.signalCode !== null, { label: `fake memda ${fm.pid} exit` }).catch(() => {});
  }
}

// -------------------------------------------------------------------------------------------------
// The manager-facts shim. `readManagerFacts` shells `launchctl`/`systemctl` by BARE NAME
// (lib/restart-ledger.js#readManagerFacts -> execBounded(exec, 'launchctl', [...])) so the command is
// PATH-resolved. On a host with no service job (a plain CI runner) the read fails and the boot row is
// `unknown`; a shim FIRST on the child's PATH that reports a non-zero last exit makes the `crash`
// attribution deterministic on every host. Prepend-only, and the child is never managed
// (CTM_MANAGED_BY_LAUNCHD=''), so nothing else in CTM consults these two names.
// -------------------------------------------------------------------------------------------------

const MGR_SHIM_DIR = 'mgr-bin';
const MGR_SHIM_FILES = {
  // macOS: `last exit code = 1` -> classifyPrevExit 'nonzero' -> `crash`. No `pid =` line, so the
  // same-activation shortcut in classifyBootCause can never fire.
  launchctl: '#!/bin/sh\n# lane-survival: force a deterministic crash attribution (no launchd job needed).\n'
    + 'printf "state = not running\\n\\tlast exit code = 1\\n"\nexit 0\n',
  // Linux: ExecMainStatus=1 (128+n would be signal) -> 'nonzero' -> `crash`.
  systemctl: '#!/bin/sh\n# lane-survival: force a deterministic crash attribution (no systemd job needed).\n'
    + 'printf "Result=exit-code\\nExecMainStatus=1\\nNRestarts=0\\n"\nexit 0\n',
};

/** Publish the launchctl/systemctl shims into `dir`; returns `dir`. */
function publishManagerShim(dir) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(MGR_SHIM_FILES)) {
    const dest = path.join(dir, name);
    fs.writeFileSync(dest, text);
    fs.chmodSync(dest, 0o755);
  }
  return dir;
}

// -------------------------------------------------------------------------------------------------
// The no-op npm the spawned CTM resolves for Memda's native-dependency repair.
//
// `lib/memda-native-health.js#resolveNpmRunner` prefers the ambient `npm_execpath` whenever it names
// an existing file and the rebuild targets the running process's own Node — that is the SOURCE lane's
// documented seam ("the caller's Node and its own/ambient npm, npmChildEnv"), and it is the ONLY lever
// over the repair: no `MEMDA_*` switch gates it (grep of lib/memda-supervisor.js / lib/memda-native-health.js).
// The repair is reached from `lib/memda-supervisor.js#bootStart`, whose gate
// (`!isIntentionallyStopped() && !isMemdaSupervisorDisabled()`, server/parts/60-run-boot.js:299) is the
// SAME predicate that gates the OAuth-proxy boot-start (:314) — and step 5b must open that gate to let
// its successor adopt the worker's proxy. So `MEMDA_DISABLED=1` covers every boot except that one.
//
// Why the repair must not run at all, not merely be reaped at teardown: `executeRepairLane`
// (lib/memda-native-health.js#executeRepairLane) runs `npm install --omit=dev --loglevel=warn` with cwd
// `<checkout>/packages/agent`, and npm resolves that to the WORKSPACE ROOT above it. On a worktree
// whose root `node_modules` is a symlink to a shared install (the layout every `qe-*` worktree uses),
// npm reifies "Removing non-directory <root>/node_modules" — it deletes the symlink and starts writing
// a REAL tree — so every later `require` in the still-running CTM child (`Cannot find module
// './lib/stream'` from `ws`) and in the next boot fails. The workspace-aware guard in
// lib/memda-native-health.js#inspectMemdaNodeModules now refuses this layout (`native_dependency_shared_node_modules`)
// BEFORE any npm command, but this shim stays: it keeps the repair from running npm at all when the
// e2e checkout's root `node_modules` happens to be a REAL directory (the guard would then pass), and it
// is the belt to the guard's braces if that guard is ever reached through another path. Pointing
// `npm_execpath` at a no-op keeps both plan commands (`install …`, `rebuild …`) exiting 0 with no
// filesystem effect, so the run neither damages the checkout nor leaves a process behind.
// `publishNpmShim` writes it; `childEnv` names it.
// -------------------------------------------------------------------------------------------------

const NPM_SHIM_DIR = 'npm-bin';
const NPM_SHIM_FILE = 'npm-shim.js';
// A comment-only program that exits 0: `resolveNpmRunner` only checks that the path EXISTS, and
// `runSourceCommand` execs it as `node <shim> <args…>`.
const NPM_SHIM_TEXT = '#!/usr/bin/env node\n'
  + "'use strict';\n"
  + '// lane-survival harness: a no-op npm. See helpers/lane-survival-harness.js#publishNpmShim.\n'
  + 'process.exit(0);\n';

/** Publish the no-op npm into `dir`; returns the shim's absolute path (the `npm_execpath` value). */
function publishNpmShim(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, NPM_SHIM_FILE);
  fs.writeFileSync(dest, NPM_SHIM_TEXT);
  fs.chmodSync(dest, 0o755);
  return dest;
}

// -------------------------------------------------------------------------------------------------
// Readers for the program store the fake-provider lane writes through.
// -------------------------------------------------------------------------------------------------

/**
 * `program_events` rows from the child's `core.db` (lib/migrations/v64-program-store.js), oldest
 * first. Read-only, through Node's built-in sqlite — no extra driver in the dependency tree.
 */
function readProgramEvents(dataDir) {
  const { DatabaseSync } = require('node:sqlite');
  let db;
  try { db = new DatabaseSync(path.join(dataDir, 'core.db'), { readOnly: true }); } catch { return []; }
  try {
    return db.prepare('SELECT id, program_id, target_ctm_session_id, kind, state, attempt_count, payload_json FROM program_events ORDER BY id').all()
      .map((row) => ({ ...row, payload: safeParse(row.payload_json) }));
  } catch { return []; /* the store may not be migrated yet */ } finally { try { db.close(); } catch { /* already closed */ } }
}

function safeParse(text) {
  try { return JSON.parse(text); } catch { return null; }
}

/**
 * The delegated-worker
 * rows the restart-strand step reads (`lib/program/watchdog-wiring-deps.js#listStrandedWorkers`
 * queries `worker_sessions WHERE terminal_at IS NULL OR terminal_at = '' AND created_at < ?`).
 * Read-only, through the child's own `core.db`, so the restart-ledger assertions read the SAME store the
 * successor's tick does — never a test-owned copy.
 */
function readWorkerRows(dataDir) {
  const { DatabaseSync } = require('node:sqlite');
  let db;
  try { db = new DatabaseSync(path.join(dataDir, 'core.db'), { readOnly: true }); } catch { return []; }
  try {
    return db.prepare('SELECT ctm_session_id, parent_ctm_session_id, terminal_at, terminal_status, failure_json, created_at, generation FROM worker_sessions ORDER BY created_at').all()
      .map((row) => ({ ...row, failure: safeParse(row.failure_json) }));
  } catch { return []; /* the store may not be migrated yet */ } finally { try { db.close(); } catch { /* already closed */ } }
}

/**
 * A session's cwd (`agent_sessions.project_path`, the column the worker-scope check reads),
 * so the test can write a brief inside the LEAD's own tree and name a worker cwd inside its scope.
 * Read-only; null when the row or the column is absent.
 */
function readSessionCwd(dataDir, ctmSessionId) {
  const { DatabaseSync } = require('node:sqlite');
  let db;
  try { db = new DatabaseSync(path.join(dataDir, 'core.db'), { readOnly: true }); } catch { return null; }
  try {
    const row = db.prepare('SELECT project_path FROM agent_sessions WHERE ctm_session_id = ? LIMIT 1').get(String(ctmSessionId));
    return row && row.project_path ? String(row.project_path) : null;
  } catch { return null; } finally { try { db.close(); } catch { /* already closed */ } }
}

/**
 * the lead NOTICE, read over the loopback hook door with NO terminal
 * attached. `POST /hook/claude/stop` with `{ctm_id, hook_event_name:'Stop'}` drains the lead's
 * in-memory worker-notice queue (lib/api/ingress.js#workerNoticeBody -> worker-notices#drainNotices)
 * and answers `{notices:[{receipt_id,text}]}`. Loopback-only (`requireLocalhost`).
 * @returns {Promise<{status:number, body:string, json:object|null}>}
 */
function drainLeadNotices(port, leadId) {
  return apiRequest(port, 'POST', '/hook/claude/stop', {
    body: { ctm_id: String(leadId), hook_event_name: 'Stop' },
  });
}

/** Count live processes whose command line names `dir` (the published fake-provider/shim bin dir). */
function processesUnder(dir) {
  const { execFileSync } = require('node:child_process');
  let out = '';
  try { out = execFileSync('ps', ['-ax', '-o', 'command'], { encoding: 'utf8', timeout: 10_000, maxBuffer: 16 * 1024 * 1024 }); } catch { return []; }
  return out.split('\n').filter((line) => line.includes(dir) && !line.includes('ps -ax'));
}

/** `{pid, command}` for every live process whose command line contains `needle` (never the ps line). */
function processesMatching(needle) {
  const { execFileSync } = require('node:child_process');
  let out = '';
  try { out = execFileSync('ps', ['-ax', '-o', 'pid=,command='], { encoding: 'utf8', timeout: 10_000, maxBuffer: 16 * 1024 * 1024 }); } catch { return []; }
  return out.split('\n').map((line) => {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    return match ? { pid: Number(match[1]), command: match[2] } : null;
  }).filter(Boolean)
    .filter((entry) => entry.command.includes(needle) && !entry.command.includes('ps -ax'));
}

// The absolute proxy script a CTM of THIS checkout spawns (`lib/oauth-proxy-supervisor.js`'s
// PROXY_SCRIPT, resolved the same way: `<packages/ctm>/oauth-proxy.js`). Used only to prove a pid is
// this checkout's proxy before signalling it.
const OAUTH_PROXY_SCRIPT_PATH = path.resolve(__dirname, '..', '..', 'oauth-proxy.js');

/**
 * Stop the oauth-proxy a `POST /api/sessions/delegate` left behind. The proxy is
 * spawned DETACHED on purpose — it outlives the CTM that started it and the next boot adopts it — so
 * SIGKILLing CTM (what `stopCtm` does, deliberately, to model a crash) never reaps it, and neither
 * does a successor booted with `MEMDA_DISABLED=1` (its boot-start gate is closed by
 * `shouldDisableAutonomousServices`, so it never adopts). Left alone, the proxy is a
 * credential-holding listener on a leased port for its own 15-minute linger
 * (`lib/model-proxy/handoff.js` PROXY_LINGER_MS). This reaps one data dir's proxy by the pid its OWN
 * instance record names, and ONLY after `isCheckoutProxy` proves the pid really is this checkout's
 * `oauth-proxy.js` — never a bare pid kill, because a recycled pid must never be signalled.
 * @returns {Promise<number|null>} the pid signalled, or null when there was nothing to stop.
 */
async function stopOauthProxy(dataDir) {
  const instanceRecord = require('../../lib/model-proxy/proxy-instance-record');
  let record = null;
  try { record = instanceRecord.readInstanceRecord({ dataDir }); } catch { return null; /* an unreadable record names no pid to stop */ }
  const pid = record && Number(record.pid);
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  if (!instanceRecord.isCheckoutProxy(pid, OAUTH_PROXY_SCRIPT_PATH)) return null;
  try { process.kill(pid, 'SIGTERM'); } catch { return null; /* already gone */ }
  await waitFor(() => !instanceRecord.isProcessAlive(pid), { label: `oauth-proxy ${pid} (${dataDir}) exits` });
  return pid;
}

/** Raw `lsof` text for the args, trying the bare name then macOS's /usr/sbin path; null if neither ran. */
function runLsof(args) {
  const { execFileSync } = require('node:child_process');
  for (const bin of ['lsof', '/usr/sbin/lsof']) {
    try {
      return execFileSync(bin, args, { encoding: 'utf8', timeout: 10_000 });
    } catch { /* expected: lsof exits 1 for "no match", and a missing bin is the next candidate's turn */ }
  }
  return null;
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return !!(err && err.code === 'EPERM'); }
}

/** Is ANY process left in the group `leaderPid` leads? ESRCH means the whole group is gone. */
function groupAlive(leaderPid) {
  try { process.kill(-leaderPid, 0); return true; } catch (err) { return !!(err && err.code === 'EPERM'); }
}

// How long a daemon group gets to drain after SIGTERM before the reap escalates to SIGKILL. Memda's
// staged teardown is documented as up to ~15 s (packages/agent/lib/process-liveness.js), so 20 s is
// one clear window rather than a guess, and it sits far under waitFor's own hang guard.
const SIGTERM_GRACE_MS = 20_000;

/** Signal the process GROUP `leaderPid` leads; false when the pid leads no group (or is already gone). */
function signalProcessGroup(leaderPid, signal) {
  try { process.kill(-leaderPid, signal); return true; } catch { return false; /* expected: pid is not a group leader or the group is gone -> the caller falls back to a single-pid signal */ }
}

/** Parse an `lsof -t` / pid-file body into a deduped list of safe integer pids (> 1). */
function parsePidList(text) {
  if (!text) return [];
  return [...new Set(String(text).split(/\s+/).map(Number))]
    .filter((pid) => Number.isSafeInteger(pid) && pid > 1);
}

/**
 * The pids LISTENING on `port` (loopback included); [] when lsof is unavailable or reports no
 * listener. A non-port (a child booted without `MEMDA_PORT`, so `Number(undefined) === NaN`) is
 * "no listener" without shelling out — `lsof -iTCP:NaN` only prints its usage text.
 */
function listenerPidsOnPort(port) {
  if (!Number.isSafeInteger(port) || port <= 0) return [];
  return parsePidList(runLsof([`-tiTCP:${port}`, '-sTCP:LISTEN', '-nP']));
}

/** The daemon pid the supervisor recorded for THIS data dir (`<configDir>/memda.pid`), or NaN. */
function readMemdaPidFile(dataDir) {
  try { return Number.parseInt(String(fs.readFileSync(path.join(dataDir, 'memda.pid'), 'utf8')).trim(), 10); } catch { return Number.NaN; }
}

/** `pid`'s working directory via lsof, or null when lsof is unavailable/errors or the pid is gone. */
function processCwd(pid) {
  const listing = runLsof(['-a', '-p', String(pid), '-d', 'cwd', '-Fn']);
  if (!listing) return null;
  const line = listing.split('\n').find((entry) => entry.startsWith('n'));
  return line ? path.resolve(line.slice(1)) : null;
}

/**
 * Is `pid` provably a Memda daemon THIS test started? Two facts must agree:
 *   1. its working directory is this checkout's `packages/agent` — the dir `spawnMemda`
 *      (lib/memda-supervisor.js:2101, `cwd: memdaDir()`) runs the daemon from, which no fake Memda
 *      (`tests/rendering/helpers`), no other checkout and no unrelated process satisfies; and
 *   2. it is EITHER the pid THIS data dir's own `memda.pid` names, OR a LISTENER on the leased `port`.
 *
 * The listener check alone is NOT enough: a supervised daemon is spawned while the harness's fake Memda
 * still holds the leased port, so for a window the real daemon is alive-but-not-yet-bound and a strict
 * "must be a listener" rule skips it (measured: the leaked daemon was the pid-file pid, listening only
 * after the fake was reaped). The pid file alone is not enough either (a recycled pid), which is what
 * the cwd proof is for. Nothing is signalled on any doubt (including a missing `lsof`, which makes the
 * cwd read null).
 */
function isCheckoutAgentDaemon(pid, { dataDir, port } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  if (processCwd(pid) !== AGENT_DIR) return false;
  return readMemdaPidFile(dataDir) === pid || listenerPidsOnPort(port).includes(pid);
}

/**
 * Every live pid that `isCheckoutAgentDaemon` accepts for this `{dataDir, port}` — the same proof the
 * reap uses, so the teardown's post-condition ("nothing it would have stopped is left") is exactly
 * checkable. A daemon killed by the reap leaves an unreadable cwd (lsof finds no process) and drops out.
 * @returns {number[]}
 */
function memdaDaemonsFor({ dataDir, port } = {}) {
  const candidates = [...new Set([readMemdaPidFile(dataDir), ...listenerPidsOnPort(port)])]
    .filter((pid) => Number.isSafeInteger(pid) && pid > 1);
  return candidates.filter((pid) => isCheckoutAgentDaemon(pid, { dataDir, port }));
}

/**
 * Stop the REAL Memda daemon a successor boot can leave behind. Step 5b's successor
 * boots with `shouldDisableAutonomousServices()` false, so CTM's Memda supervisor takes its normal boot
 * path (`lib/memda-supervisor.js#bootStart`): it finds the harness's fake Memda on the leased
 * `MEMDA_PORT`, does not recognise that build, SIGTERMs it and `spawnMemda`s a REAL daemon
 * (`cwd=<checkout>/packages/agent`, detached, `MEMDA_DATA_DIR=<dataDir>/memda-data`). `stopCtm`
 * SIGKILLs the CTM, so nothing stops that daemon and it keeps the leased port — the leak this reaps.
 *
 * The candidate pids come from the supervisor's OWN pid file (`<configDir>/memda.pid`, config dir =
 * `CTM_DATA_DIR`) UNIONED with every pid LISTENING on the port this test handed the child, and a
 * candidate is signalled ONLY after `isCheckoutAgentDaemon` proves it (cwd = this checkout's
 * `packages/agent`, AND named by this data dir's pid file or bound to its port) — see that function for
 * why the pid file is admitted even when the daemon has not yet bound the leased port.
 *
 * The signal goes to the daemon's whole process GROUP, not to the leader alone: `spawnMemda` passes
 * `detached: true`, so the daemon leads a group that also holds the brain/runtime workers it forks, and
 * a leader-only SIGTERM was measured to orphan them (2 `brain-read-worker` + 1 `brain-owner-worker`,
 * still running against the boot's `memda-data` files). SIGTERM is tried first (the daemon drains in
 * stages); a group that outlives the grace window is SIGKILLed, and the final wait is allowed to reject
 * so a daemon that survives BOTH signals fails teardown loudly instead of leaving `rmSync` to die on a
 * non-empty directory.
 * @returns {Promise<number[]>} the pids signalled (usually one), or [] when there was nothing provably ours.
 */
async function stopMemdaDaemon(dataDir, port) {
  const stopped = [];
  for (const pid of memdaDaemonsFor({ dataDir, port })) {
    // `-pid` signals the daemon's whole group; a pid that leads no group throws ESRCH, so fall back to
    // the single process (already-gone is fine — the wait below then sees it absent).
    if (!signalProcessGroup(pid, 'SIGTERM')) { try { process.kill(pid, 'SIGTERM'); } catch { /* expected: the daemon exited between the identity proof and this signal */ } }
    let gone = false;
    try {
      await waitFor(() => !groupAlive(pid) && !pidAlive(pid), { timeoutMs: SIGTERM_GRACE_MS, label: `Memda daemon ${pid} group (${dataDir}) exits on SIGTERM` });
      gone = true;
    } catch { /* expected: the group outlived the SIGTERM grace window -> escalate to SIGKILL below */ }
    if (!gone) {
      if (!signalProcessGroup(pid, 'SIGKILL')) { try { process.kill(pid, 'SIGKILL'); } catch { /* expected: the daemon exited during the grace window */ } }
      // No catch: a group that survives even SIGKILL must fail the teardown (the caller deletes the
      // root next), and the named label makes that failure legible.
      await waitFor(() => !groupAlive(pid) && !pidAlive(pid), { label: `Memda daemon ${pid} process group (${dataDir}) exits` });
    }
    stopped.push(pid);
  }
  return stopped;
}

function dataDirFor(root, name) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// The child environment. Mirrors tests-integration/instance-lock-boot.test.js#childEnv -- the same
// seams server-fixture uses (the env-guard preload strips an inherited CTM_DATA_DIR unless
// CTM_TEST_CHILD_DATA_DIR names it), plus an explicit ledger path inside the child's OWN data dir so
// the boot row this test asserts on is never confused with another file's run-wide ledger.
function childEnv({ dataDir, port, ledgerPath, memdaDir }) {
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
    // A runtime bearer the program doors accept (lib/runtime-goal-api.js). A fixed test value;
    // the inherited CTM_TOKEN was just stripped above so this is the only one the child sees.
    CTM_TOKEN: CTM_TEST_TOKEN,
    MEMDA_DATA_DIR: memdaDir || path.join(dataDir, 'memda-data'),
    CTM_RESTART_LEDGER_PATH: ledgerPath,
    CTM_HOST: '127.0.0.1',
    CTM_MANAGED_BY_LAUNCHD: '',
    CTM_LAUNCHD_LABEL: '',
    // Name the manager unit EXPLICITLY, so `readManagerFacts` attributes `manager.unit`
    // even on a host whose own cgroup is a `.scope` (systemd-run --scope, a CI runner) and no unit
    // is derivable from /proc/self/cgroup. The value is the brand's checkout unit, not a literal.
    CTM_SYSTEMD_UNIT: BRAND.checkoutServiceUnit,
    CTM_TLS_CERT: '',
    CTM_TLS_KEY: '',
    CTM_SKIP_DOTENV: '1',
    MEMDA_DISABLED: '1',
    // A test must never run a real `npm install`. The supervisor's deps-repair path
    // (lib/memda-supervisor.js#maybeHandleDepsFailure -> depsRepairEnabled(), gate at :2309, default
    // :370 `MEMDA_DEPS_REPAIR !== '0'`) classifies a Memda child exit as `deps_incomplete` and then
    // runs a ONE-SHOT, marker-guarded `npm install` in packages/agent (up to 180 s, memda-supervisor.js
    // :2578). In a deflake snapshot (and here) Memda's deps look incomplete, so the supervised Memda a
    // restart case boots makes CTM launch that install DETACHED: it is reparented to the service manager
    // and outlives the test, so deflake's runner-closure check correctly sees a live process in the
    // test's group and blocks every campaign even when the test passes. `MEMDA_DISABLED=1` above does
    // NOT cover this path (it is a different switch); this one is the supervisor's own. `childEnv` is
    // spread FIRST by `spawnCtm`, so a caller's `extraEnv` still wins — but no caller sets it back.
    MEMDA_DEPS_REPAIR: '0',
    // `MEMDA_DEPS_REPAIR=0` closes only the supervisor's POST-EXIT deps-repair path. A SECOND
    // `npm install` comes from the BOOT-TIME native-dependency repair, and no `MEMDA_*` switch gates
    // it (see `publishNpmShim` above for the file:line chain and why `MEMDA_DISABLED=1` cannot cover
    // step 5b). The lever is `npm_execpath`: `lib/memda-native-health.js#resolveNpmRunner` prefers it
    // whenever it names an existing file, so pointing it at the no-op shim makes every repair command a
    // no-op. `spawnCtm` publishes the file at this exact path before it spawns; nothing else in CTM
    // reads it, and `MEMDA_DEPS_REPAIR=0` short-circuits the other path before it resolves npm at all.
    npm_execpath: path.join(dataDir, NPM_SHIM_DIR, NPM_SHIM_FILE),
    CTM_EXIT_IF_ORPHANED: '0',
  };
}

/**
 * Spawn a CTM child. `port` is REQUIRED and must be a leased number (pickPortNumber) -- this helper
 * never picks one, so a restart reuses the same port deliberately.
 *
 * The manager shim is published under the child's OWN data dir and prepended to PATH AFTER
 * `extraEnv` is merged, so a fake-provider PATH (also a prepend) can never drop it. That makes the
 * `crash` attribution in the restart ledger identical on a host WITH and WITHOUT a service job.
 * @returns {{ proc, pid, port, dataDir, ledgerPath, memdaDir, mgrBinDir, env, getLog: () => string }}
 */
function spawnCtm({ dataDir, port, ledgerPath, memdaDir, extraEnv = {} } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const envFile = path.join(dataDir, '.env');
  // A fixture-owned .env keeps first-run setup off the package config (same rule as server-fixture).
  if (!fs.existsSync(envFile)) fs.writeFileSync(envFile, '# lane-survival fixture\n', { flag: 'wx' });
  const env = { ...childEnv({ dataDir, port, ledgerPath, memdaDir }), ...extraEnv };
  const mgrBinDir = publishManagerShim(path.join(dataDir, MGR_SHIM_DIR));
  env.PATH = `${mgrBinDir}${path.delimiter}${env.PATH || process.env.PATH || ''}`;
  // The no-op npm `childEnv` names, written BEFORE the spawn so it is on disk by the time the
  // boot-time native-dependency repair resolves it. `extraEnv` can no longer displace it — a caller
  // overriding `npm_execpath` would re-open the repair this file exists to keep out of a test run.
  publishNpmShim(path.join(dataDir, NPM_SHIM_DIR));
  env.npm_execpath = path.join(dataDir, NPM_SHIM_DIR, NPM_SHIM_FILE);
  // `detached: true` makes the CTM child its OWN session/process-group leader, so
  // `stopCtm` can reap the WHOLE group this test started (`-child.pid`) and never the runner's own
  // group (a non-detached child shares the runner's pgid, where `kill(-pid)` would either miss or —
  // worse — signal foreign members). The group reap is the SECOND line of defence, for any grandchild
  // that outlives the leader while staying in its group; the `npm_execpath` no-op above is the first,
  // and stops the repair from writing into the checkout at all. stdio stays piped so the child's log
  // is still captured; detaching does not change its parent pid.
  const proc = spawn(process.execPath, [SERVER_JS_PATH], { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let log = '';
  proc.stdout.on('data', (chunk) => { log += chunk.toString(); });
  proc.stderr.on('data', (chunk) => { log += chunk.toString(); });
  return { proc, pid: proc.pid, port, dataDir, ledgerPath, memdaDir: env.MEMDA_DATA_DIR, mgrBinDir, env, getLog: () => log };
}

/** Resolve the port once the child answers a TCP connect, or reject if it exits first. */
async function waitForReady(child, { label = `ctm child ${child.pid} ready` } = {}) {
  await waitFor(async () => {
    if (child.proc.exitCode !== null || child.proc.signalCode !== null) {
      throw new Error(`ctm child ${child.pid} exited before binding :${child.port} (code=${child.proc.exitCode} signal=${child.proc.signalCode})\n${child.getLog().slice(-4000)}`);
    }
    return (await probePort(child.port)).refused === false;
  }, { label });
  return child.port;
}

/** Resolve `{ code, signal }` once the child is gone; the default deadline is the file's hang guard. */
async function waitForExit(child) {
  await waitFor(() => child.proc.exitCode !== null || child.proc.signalCode !== null, {
    label: `ctm child ${child.pid} exit`,
  });
  return { code: child.proc.exitCode, signal: child.proc.signalCode };
}

/** SIGKILL: no shutdown hook runs, so the clean-shutdown marker is never written (the `crash` case). */
async function killCtm(child) {
  try { process.kill(child.pid, 'SIGKILL'); } catch { /* already gone */ }
  return waitForExit(child);
}

/** SIGTERM: the graceful path writes the clean-shutdown marker (the `planned` case). */
async function termCtm(child) {
  try { process.kill(child.pid, 'SIGTERM'); } catch { /* already gone */ }
  return waitForExit(child);
}

/** Is anything listening on `port` on loopback? `{refused:true}` ONLY for ECONNREFUSED. */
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
  return raw.split('\n').filter(Boolean)
    .map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .filter(Boolean);
}

/** Every `method:'boot'` row (the attribution row), oldest first. */
function bootRows(filePath) {
  return readLedgerRows(filePath).filter((row) => row.method === 'boot');
}

function readJsonFile(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return null; }
}

/**
 * POST a graceful CTM restart (`POST /api/restart/ctm`). The door requires a requester identity
 * (X-CTM-Restart-Requester) or it answers 409 `restart_requester_required`; the `bin/restart-ctm.sh`
 * path sends the same header.
 * @returns {Promise<{status:number, body:string, json:object|null}>}
 */
function postRestartCtm(port, { requester = 'lane-survival', reason = 'api-restart' } = {}) {
  const http = require('node:http');
  const payload = JSON.stringify({});
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: `/api/restart/ctm?reason=${encodeURIComponent(reason)}`,
      method: 'POST',
      headers: {
        'X-CTM-Restart-Requester': requester,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(body); } catch { /* a non-JSON body is reported as-is */ }
        resolve({ status: res.statusCode, body, json });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

/**
 * Stop a child this run owns, reaping its WHOLE process group. `spawnCtm` passes `detached: true`,
 * so `child.pid` leads its own group and `-child.pid` names exactly the CTM tree this test started —
 * never the runner's group. That matters because a CTM grandchild can be ORPHANED while staying in
 * the group: the Memda supervisor's boot-time native-dependency repair
 * (`lib/memda-supervisor.js#bootStart` -> `lib/memda-native-health.js#rebuildMemdaNativeDeps`)
 * spawned `npm install --omit=dev` non-detached before the shim neutered it (see `publishNpmShim`), so a
 * SIGKILL of the CTM leader reparented the install to the service manager but left it in the group; a
 * leader-only kill (the earlier shape) leaked it into deflake's runner-closure probe. The reap is
 * driven by GROUP liveness, not the leader's exit
 * state, so an orphaned grandchild is still collected. SIGTERM the group first (CTM drains
 * gracefully), grace, then SIGKILL the group, then wait until `groupAlive` is false. Never throws —
 * the caller's post-condition assertion (the `test.after` group check) owns a leftover verdict.
 */
async function stopCtm(child) {
  if (!child || !child.proc || !Number.isSafeInteger(child.pid) || child.pid <= 1) return;
  if (groupAlive(child.pid)) {
    // A pid that leads no group throws ESRCH; the single-pid fallback then covers a child whose
    // group was already reaped but whose leader is somehow still alive.
    if (!signalProcessGroup(child.pid, 'SIGTERM')) { try { process.kill(child.pid, 'SIGTERM'); } catch { /* expected: the leader is already gone */ } }
    let gone = false;
    try {
      await waitFor(() => !groupAlive(child.pid), { timeoutMs: SIGTERM_GRACE_MS, label: `ctm child ${child.pid} process group exits on SIGTERM` });
      gone = true;
    } catch { /* expected: the group outlived the SIGTERM grace window -> escalate to SIGKILL below */ }
    if (!gone) {
      if (!signalProcessGroup(child.pid, 'SIGKILL')) { try { process.kill(child.pid, 'SIGKILL'); } catch { /* expected: the group drained during the grace window */ } }
      try { await waitFor(() => !groupAlive(child.pid), { label: `ctm child ${child.pid} process group exits` }); } catch { /* the hang guard owns the verdict; the test.after group assertion names any leftover */ }
    }
  }
  try { await waitForExit(child); } catch { /* the hang guard owns the verdict */ }
}

module.exports = {
  SERVER_JS_PATH,
  AGENT_DIR,
  CTM_TEST_TOKEN,
  FAKE_MEMDA_PATH,
  FAKE_CATALOG_MODEL,
  FAKE_CATALOG_PROVIDER,
  MGR_SHIM_DIR,
  NPM_SHIM_DIR,
  NPM_SHIM_FILE,
  publishNpmShim,
  makeRoot,
  dataDirFor,
  childEnv,
  publishFakeProvider,
  fakeProviderEnv,
  spawnFakeMemda,
  waitForFakeMemda,
  seedFakeMemdaCatalog,
  stopFakeMemda,
  publishManagerShim,
  readProgramEvents,
  readWorkerRows,
  readSessionCwd,
  drainLeadNotices,
  processesUnder,
  processesMatching,
  stopOauthProxy,
  stopMemdaDaemon,
  pidAlive,
  groupAlive,
  signalProcessGroup,
  listenerPidsOnPort,
  readMemdaPidFile,
  processCwd,
  isCheckoutAgentDaemon,
  memdaDaemonsFor,
  apiRequest,
  apiGet,
  apiPost,
  spawnCtm,
  waitForReady,
  waitForExit,
  killCtm,
  termCtm,
  stopCtm,
  probePort,
  readLedgerRows,
  bootRows,
  readJsonFile,
  postRestartCtm,
  pickPortNumber,
  waitFor,
};
