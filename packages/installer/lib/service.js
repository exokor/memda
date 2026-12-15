'use strict';

// start / stop / status. Process management stays in the repo: `npm start` launches CTM (which
// supervises Memda) and `npm run stop` asks CTM to stop Memda. The installer only adds a pid file
// (so it can find the group again), a log file and a scrubbed environment.

const nodeFs = require('node:fs');
const nodeChild = require('node:child_process');
const nodeHttp = require('node:http');
const nodeNet = require('node:net');
const path = require('node:path');
const { InstallError } = require('./layout');
const { instancePorts } = require('./doctor');
const { pluginEnv } = require('./plugins');
// Win32 has no process group. A stop there goes through the seam's killTree (taskkill /T /F).
const { killTree: platformKillTree } = require('../../shared/platform/process-tree.js');

// Anything inherited from another CTM/Memda (for example a primary's CTM_PORT=5000 or its API
// token) must not steer this instance. Both brand prefixes are scrubbed: the runtime reads the
// underscored spelling for most names (its API token, data dir, process role, db backend).
// MEMDA_MCP_AUTO_CONFIG=0 is the documented opt-out of Memda editing coding-client configs, so it passes.
const SCRUB = /^(CTM_|(?:MEMDA)_(?!MCP_AUTO_CONFIG$)|OAUTH_PROXY_|DEV_CTM_|DEV_MEMDA_|DEV_INSTANCE_)/;

function buildServiceEnv(base, layout, port, nodeDir) {
  const env = {};
  for (const [k, v] of Object.entries(base)) if (!SCRUB.test(k) && v !== undefined) env[k] = v;
  if (nodeDir) env.PATH = `${nodeDir}${path.delimiter}${env.PATH || '/usr/bin:/bin'}`;
  Object.assign(env, {
    CTM_PORT: String(port),
    MEMDA_PORT: String(port + 1),
    OAUTH_PROXY_PORT: String(port + 2),
    // The MCP gateway defaults to 3458, its config to ~/.memda/mcp-gateway.json and its admin token to
    // ~/.memda/live-data. Pinned here: the gateway port (n+4), the gateway config file, the snapshot
    // roots that live next to it, and the admin token. This redirects ONLY the gateway config, its
    // snapshots and the admin token; other core writes under ~/.memda remain a known follow-up.
    MEMDA_MCP_GATEWAY_PORT: String(port + 4),
    MEMDA_MCP_GATEWAY_CONFIG: path.join(layout.dataDir, 'mcp-gateway.json'),
    // By default the gateway outlives Memda (so Memda restarts never drop client connections). An
    // install's `stop` signals only its own process group, which would strand the gateway on n+4 and
    // make the next `start` refuse that port, so the install's gateway is tied to its Memda instead.
    MEMDA_MCP_GATEWAY_SURVIVE: '0',
    MEMDA_MCP_GATEWAY_ADMIN_TOKEN_FILE: path.join(layout.dataDir, 'live-data', `mcp-gateway-admin-${port + 4}.token`),
    // The ONE signal that this is an installer-made instance (not a primary, even one with a migrated data
    // dir). Gws routing files, the gws wrapper and the config cache are rooted here; unset means ~/.memda.
    MEMDA_INSTALL_ROOT: layout.root,
    CTM_DATA_DIR: layout.dataDir,
    MEMDA_DATA_DIR: layout.dataDir,
    MEMDA_SESSIONS_DIR: path.join(layout.dataDir, 'sessions'),
    CTM_HOST: '127.0.0.1',
    CTM_INSTANCE_TAG: `oss-${port}`,
    CTM_MANAGED_BY_LAUNCHD: '0',
    CTM_TLS_CERT: '',
    CTM_TLS_KEY: '',
    // Plugin host: the installer's plugins list + where bare plugin names resolve from (see lib/plugins.js).
    ...pluginEnv(layout),
  });
  return env;
}

function readPidFile(layout, fs = nodeFs) {
  try { return JSON.parse(fs.readFileSync(layout.pidFile, 'utf8')); } catch { return null; }
}

// Alive AND still the process-group leader we created (guards against pid reuse). On win32 there is
// no process group and no `ps`: the group lookup is skipped and liveness is the whole test.
function ownedPid(deps, rec) {
  if (!rec || !Number.isInteger(rec.pid) || rec.pid <= 1) return false;
  if (!deps.isAlive(rec.pid)) return false;
  if ((deps.platform || process.platform) === 'win32') return true;
  const r = deps.run('ps', ['-o', 'pgid=', '-p', String(rec.pid)]);
  return r.status === 0 && String(r.stdout).trim() === String(rec.pid);
}

// Stop one pid and its tree. POSIX: today's process-group signal (never a negative-pid kill outside
// the seam would be a seam-lint site; the real deps own that call). win32: killTree, which is always
// forceful, so there is no second, graceful step to take.
async function stopOwned(deps, pid, platform) {
  if (platform === 'win32') {
    await deps.killTree(pid, { platform });
    return;
  }
  deps.killGroup(pid, 'SIGTERM');
}

async function probe(deps, port, urlPath) {
  try { return await deps.httpGet(`http://127.0.0.1:${port}${urlPath}`); } catch { return 0; }
}

async function getStatus(deps, layout, marker) {
  const fs = deps.fs || nodeFs;
  const rec = readPidFile(layout, fs);
  const running = ownedPid(deps, rec);
  const port = (rec && rec.port) || marker.port;
  const out = { running, pid: running ? rec.pid : null, port, dataDir: layout.dataDir };
  out.ctm = await probe(deps, port, '/livez');
  out.memda = await probe(deps, port + 1, '/healthz');
  return out;
}

async function waitFor(deps, check, timeoutMs, stepMs = 1000) {
  const deadline = deps.now() + timeoutMs;
  for (;;) {
    if (await check()) return true;
    if (deps.now() >= deadline) return false;
    await deps.sleep(stepMs);
  }
}

// The Node to run CTM with. node_modules holds native modules built for the ABI recorded in the marker
// (install/update record the Node that ran `npm ci`); a Node with another ABI makes CTM die at boot.
// Prefer the recorded Node while it still has that ABI, else the invoking Node if it matches; otherwise
// refuse before spawning anything. A marker written before these fields existed keeps the old behaviour.
function resolveServiceNode(deps, layout, marker) {
  const fs = deps.fs || nodeFs;
  const want = marker.nodeAbi ? String(marker.nodeAbi) : '';
  if (!want) return deps.execPath;
  const recorded = typeof marker.nodePath === 'string' ? marker.nodePath : '';
  let recordedAbi = '';
  if (recorded && fs.existsSync(recorded)) {
    if (recorded === deps.execPath) recordedAbi = String(deps.nodeAbi || '');
    else {
      const r = deps.run(recorded, ['-p', 'process.versions.modules']);
      if (r.status === 0) recordedAbi = String(r.stdout).trim();
    }
    if (recordedAbi === want) return recorded;
  }
  if (String(deps.nodeAbi || '') === want) return deps.execPath;
  const recordedState = !recorded ? 'not recorded'
    : (recordedAbi ? `${recorded}, now ABI ${recordedAbi}` : `${recorded}, missing or not runnable`);
  throw new InstallError(
    `the dependencies in ${layout.source} were built for Node ABI ${want} (recorded Node: ${recordedState}), `
    + `but this Node (${deps.execPath}) is ABI ${deps.nodeAbi || 'unknown'}; `
    + `run \`create-memda update\` with this Node to rebuild them, or run create-memda with a Node of ABI ${want}`,
  );
}

async function startService(deps, layout, marker, { waitSeconds = 120, noWait = false } = {}) {
  const fs = deps.fs || nodeFs;
  const port = marker.port;
  // The five listeners are port..port+4; a hand-edited or corrupt marker must not make us bind past 65535.
  if (!Number.isInteger(port) || port < 1 || port + 4 > 65535) {
    throw new InstallError(`the install marker has port ${port}, but an instance uses ports n..n+4 and n+4 must be <= 65535; re-install with --port <n> between 1024 and 65531`);
  }
  const st = await getStatus(deps, layout, marker);
  if (st.running) return { ...st, alreadyRunning: true };
  const busy = [];
  for (const p of instancePorts(port)) if (!(await deps.isPortFree(p))) busy.push(p);
  if (busy.length) {
    throw new InstallError(`port(s) ${busy.join(', ')} already in use (not by this install); re-install with --port <n> or stop whatever holds them`);
  }
  if (!fs.existsSync(path.join(layout.source, 'node_modules'))) throw new InstallError('dependencies are missing; run `create-memda update` (or reinstall)');
  const nodePath = resolveServiceNode(deps, layout, marker);
  fs.mkdirSync(layout.dataDir, { recursive: true });
  fs.mkdirSync(layout.logsDir, { recursive: true });
  fs.mkdirSync(layout.runDir, { recursive: true });
  const env = buildServiceEnv(deps.env, layout, port, path.dirname(nodePath));
  const pid = deps.spawnDetached('npm', ['start', '--silent'], { cwd: layout.source, env, logFile: layout.logFile });
  fs.writeFileSync(layout.pidFile, `${JSON.stringify({ pid, port, startedAt: new Date(deps.now()).toISOString() })}\n`);
  if (noWait) return { running: true, pid, port, ctm: 0, memda: 0 };
  const ready = await waitFor(deps, async () => {
    if (!deps.isAlive(pid)) return true; // died: stop waiting, report below
    return (await probe(deps, port, '/livez')) === 200 && (await probe(deps, port + 1, '/healthz')) === 200;
  }, waitSeconds * 1000);
  const after = await getStatus(deps, layout, marker);
  if (!ready || !after.running || after.ctm !== 200 || after.memda !== 200) {
    throw new InstallError(`CTM/Memda did not become healthy (CTM ${after.ctm}, Memda ${after.memda}); see ${layout.logFile}`);
  }
  return after;
}

// The real dependency bag startService/stopService run against, built from node builtins only. `bin/
// create-memda.js` builds the same shape (with a few extras it needs); this copy exists so a caller
// that is NOT the CLI -- the migrator's `service` step -- can start an install without
// reaching into the CLI. Every test injects its own bag, so nothing here runs under `node --test`.
function realServiceDeps(env = process.env) {
  return {
    fs: nodeFs,
    env,
    platform: process.platform,
    execPath: process.execPath,
    nodeAbi: process.versions.modules,
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    isAlive: (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } },
    run: (cmd, args, opts = {}) => {
      const r = nodeChild.spawnSync(cmd, args, { encoding: 'utf8', timeout: 30_000, ...opts });
      return { status: r.error ? 127 : r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
    },
    killGroup: (pid, sig) => { try { process.kill(-pid, sig); } catch { /* expected: the group is already gone */ } },
    // The win32 stop. taskkill /PID <pid> /T /F, and never a system call of our own.
    killTree: (pid, opts = {}) => platformKillTree(pid, { ...opts, platform: opts.platform || process.platform }),
    isPortFree: (port) => new Promise((resolve) => {
      const srv = nodeNet.createServer();
      srv.once('error', () => resolve(false));
      srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
    }),
    httpGet: (url) => new Promise((resolve) => {
      const req = nodeHttp.get(url, { timeout: 3000 }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on('error', () => resolve(0));
      req.on('timeout', () => { req.destroy(); resolve(0); });
    }),
    spawnDetached: (cmd, args, { cwd, env: childEnv, logFile }) => {
      const fd = nodeFs.openSync(logFile, 'a');
      const child = nodeChild.spawn(cmd, args, { cwd, env: childEnv, detached: true, stdio: ['ignore', fd, fd] });
      child.unref();
      nodeFs.closeSync(fd);
      return child.pid;
    },
  };
}

async function stopService(deps, layout, marker, { timeoutSeconds = 30 } = {}) {
  const fs = deps.fs || nodeFs;
  const rec = readPidFile(layout, fs);
  if (!ownedPid(deps, rec)) {
    fs.rmSync(layout.pidFile, { force: true });
    return { stopped: false, reason: 'not running' };
  }
  // Memda first, through the repo's own stop script (CTM's /api/stop/memda).
  deps.run('npm', ['run', '--silent', 'stop'], { cwd: layout.source, env: buildServiceEnv(deps.env, layout, rec.port, path.dirname(deps.execPath)) });
  const platform = deps.platform || process.platform;
  await stopOwned(deps, rec.pid, platform);
  let gone = await waitFor(deps, async () => !deps.isAlive(rec.pid), timeoutSeconds * 1000, 250);
  if (!gone && platform !== 'win32') {
    deps.killGroup(rec.pid, 'SIGKILL');
    gone = await waitFor(deps, async () => !deps.isAlive(rec.pid), 5000, 250);
  }
  if (!gone) throw new InstallError(`pid ${rec.pid} did not exit`);
  fs.rmSync(layout.pidFile, { force: true });
  return { stopped: true, pid: rec.pid };
}

module.exports = { SCRUB, buildServiceEnv, readPidFile, ownedPid, probe, waitFor, getStatus, resolveServiceNode, startService, stopService, realServiceDeps };
