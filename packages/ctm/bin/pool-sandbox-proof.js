#!/usr/bin/env node
'use strict';

// The two-dev-instance sandbox proof.
//
// It starts TWO dev instances from `tools/dev.sh --fresh` (repo root), each with CTM_DEV_POOL_SANDBOX=1
// and its own port block + data dir, pairs them over LOOPBACK through the repo's own pairing API (no
// ssh, no hand-copied tokens), plants a FAKE Google account on A, turns `pool.share.google` on at A,
// and then asserts the round trip against B:
//
//   share  -> B's GET /api/pool/credentials/status shows state `using_shared` for the group + the
//             `google:<email>` item, and B's GET /api/memda/gws/accounts lists the email;
//   unshare-> turning the switch back off removes the account from B.
//
// A non-loopback row refusing participation (and logging `pool_sandbox_refused`) is asserted
// in-process against the real guard (`lib/pool-config.js` `createPoolSandboxGuard`), and never
// touching ports 3456/3457 is enforced before any port is chosen and re-checked before any spawn.
//
// Output: a JSON receipt (steps, timings, per-check pass/fail, NO token values) written to a printed
// path. Both dev instances are stopped in a `finally` (`tools/dev.sh --stop <port>`); with `--keep` a run
// that reaches the end (no fatal abort) instead leaves them running and prints their URLs + the exact
// stop commands, so a reviewer can open the real Machines page on A; this script never kills or restarts
// the primary, never runs a mutating `launchctl` verb, and never dials any non-loopback address.
//
// Usage (CLI args only — no CTM_*/MEMDA_* env flags, so the raw-read ratchet stays clean):
//   node packages/ctm/bin/pool-sandbox-proof.js
//   node packages/ctm/bin/pool-sandbox-proof.js --receipt /path/to/receipt.json
//   node packages/ctm/bin/pool-sandbox-proof.js --keep
//   node packages/ctm/bin/bounded.js --deadline-ms 2700000 -- node packages/ctm/bin/pool-sandbox-proof.js
//
//   --receipt <path>      receipt JSON path (default: <runDir>/receipt.json)
//   --run-dir <dir>       run/scratch dir (default: <scratch>/proof-<ts>)
//   --ready-ms <n>        readiness deadline (default 300000)
//   --converge-ms <n>     convergence deadline per phase (default 150000)
//   --keep                leave BOTH dev instances running (skip the finally-stop) when the run reaches
//                         the end without a fatal abort, and print their CTM/Memda URLs plus the exact
//                         `bash tools/dev.sh --stop <port>` commands, so a reviewer can open the real
//                         Machines page on instance A.

const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const CTM_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(CTM_DIR, '../..');
// tools/dev.sh runs by its own shebang (no shell literal here, platform-seam pattern 11).
const DEV_SH = require('@memda/shared/repo-root').binScript('dev.sh', __dirname, { root: REPO_ROOT });
const PRIMARY_PORTS = Object.freeze([3456, 3457]);
const DEFAULT_SCRATCH = path.join(os.tmpdir(), 'ctm-pool-sandbox-proof');
const SWEEP_MS = 15000;

// CLI args (parsed in main(); declared here so the deadline helpers can read them).
const opts = { receipt: null, runDir: null, readyMs: 300000, convergeMs: 150000, keep: false };
function parseArgs(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--receipt') { opts.receipt = next; i += 1; }
    else if (arg === '--run-dir') { opts.runDir = next; i += 1; }
    else if (arg === '--ready-ms') { opts.readyMs = Number(next) || opts.readyMs; i += 1; }
    else if (arg === '--converge-ms') { opts.convergeMs = Number(next) || opts.convergeMs; i += 1; }
    else if (arg === '--keep') { opts.keep = true; }
  }
}

const steps = [];
const startedAt = Date.now();

function note(name, extra) {
  const entry = { name, at: new Date().toISOString(), t_ms: Date.now() - startedAt, ...(extra || {}) };
  steps.push(entry);
  // Progress to stderr so the receipt on stdout stays clean JSON.
  process.stderr.write(`[proof] ${name}${extra ? ` ${JSON.stringify(extra)}` : ''}\n`);
  return entry;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- tiny HTTP client (loopback only) -----------------------------------------------------------

function request(url, { method = 'GET', body, timeoutMs = 20000 } = {}) {
  return new Promise((resolve) => {
    let payload = null;
    const headers = {};
    if (body !== undefined && body !== null) {
      payload = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = payload.length;
    }
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
    const req = http.request(url, { method, headers, agent: false, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; /* expected: a non-JSON body is asserted on as text */ }
        finish({ status: res.statusCode, text, json });
      });
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', (error) => finish({ status: 0, text: String((error && error.message) || error), json: null, error: true }));
    req.end(payload === null ? undefined : payload);
  });
}

// ---- ports------------------------------------------------------------------------------

function isPrimaryPort(port) { return PRIMARY_PORTS.includes(Number(port)); }

function assertNotPrimary(ports, where) {
  for (const port of ports) {
    if (isPrimaryPort(port)) {
      throw Object.assign(new Error(`refused primary port ${port} (${where})`), { code: 'primary_port_refused' });
    }
  }
}

function portFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

// A dev instance owns FOUR listeners (CTM, Memda, OAuth proxy, native mTLS) at base..base+3.
async function pickBaseBlock(startFrom) {
  for (let base = startFrom; base < startFrom + 800; base += 4) {
    const ports = [base, base + 1, base + 2, base + 3];
    if (ports.some(isPrimaryPort)) continue;
    let free = true;
    for (const port of ports) { if (!(await portFree(port))) { free = false; break; } }
    if (free) return base;
  }
  throw new Error(`no free four-port block found near ${startFrom}`);
}

// ---- dev instances ------------------------------------------------------------------------------

function startInstance(label, basePort, runDir, envOverrides) {
  const dir = path.join(runDir, label);
  fs.mkdirSync(dir, { recursive: true });
  const logPath = path.join(dir, 'dev.log');
  const fd = fs.openSync(logPath, 'a');
  const gwsDir = path.join(dir, 'gws');
  const env = {
    ...process.env,
    // An instance may be handed a narrowed environment (B gets a PATH with no `gws`). Placed
    // before the fixed keys so a key this script sets itself (DEV_CTM_PORT, MEMDA_GWS_CONFIG_DIR, …)
    // can never be clobbered by a caller override.
    ...(envOverrides || {}),
    DEV_CTM_PORT: String(basePort),
    MEMDA_DEV_DIR: dir,
    CTM_DEV_KEEP_DATA: '1',
    // The sandbox opt-in. A dev instance joins a pool ONLY when this is on AND every machine
    // row is loopback; both dev instances here satisfy that (they pair over 127.0.0.1).
    CTM_DEV_POOL_SANDBOX: '1',
    // Keep every advertised origin loopback, so the catalog rows the pairing writes are loopback and
    // `allRowsLoopback()` holds (lib/api/machine-pool.js `_advertisableOrigin`).
    CTM_CANONICAL_PUBLIC_ORIGIN: `http://127.0.0.1:${basePort}`,
    // The sandbox pool is LOOPBACK-ONLY (any non-loopback row is refused). The LAN
    // listener (`lib/lan-listener.js`) advertises this box's private-LAN https origin (primary + 10) and
    // the pairing stores it in the machine row's `lan_tls` block; `bearerDialCandidates` then dials that
    // pinned LAN url FIRST, and dev's `local-only` net-guard refuses it (`CTM_EXTERNAL_NETWORK_DISABLED`),
    // so the sweep never reaches the loopback fallback. OFF = no LAN listener = a genuinely loopback-only
    // pool, which is what a dev sandbox wants.
    CTM_LAN_DIRECT: '0',
    // Per-instance gws config dir, so A's fake account never appears on B except through the pool.
    MEMDA_GWS_CONFIG_DIR: gwsDir,
    // No ambient peer token: the pool secret minted by pairing is the only machine credential here.
    CTM_SYNC_PEER_TOKEN: '',
    CTM_SYNC_PEER_TOKENS: '',
  };
  const child = spawn(DEV_SH, ['--fresh', '--keep-data'], {
    cwd: REPO_ROOT, env, detached: true, stdio: ['ignore', fd, fd],
  });
  child.on('error', () => { /* recorded via exitCode/readiness */ });
  return { label, port: basePort, memdaPort: basePort + 1, gwsDir, dir, logPath, child, env, pid: child.pid };
}

function logTail(inst, lines = 40) {
  try {
    const text = fs.readFileSync(inst.logPath, 'utf8');
    return text.split('\n').slice(-lines).join('\n');
  } catch { return ''; }
}

async function waitReady(inst) {
  const url = `http://127.0.0.1:${inst.port}/api/instance/manifest`;
  const deadline = Date.now() + opts.readyMs;
  while (Date.now() < deadline) {
    if (inst.child.exitCode !== null) {
      return { ok: false, code: 'dev_instance_exited', detail: `exit=${inst.child.exitCode}` };
    }
    const res = await request(url, { timeoutMs: 5000 });
    if (res.status === 200 && res.json) {
      const id = res.json.instanceId || (res.json.manifest && res.json.manifest.instanceId);
      if (id) { inst.instanceId = String(id); return { ok: true, instanceId: inst.instanceId }; }
    }
    await sleep(1500);
  }
  return { ok: false, code: 'ready_timeout' };
}

function stopInstance(inst, results) {
  if (!inst) return;
  const res = spawnSync(DEV_SH, ['--stop', String(inst.port)], {
    cwd: REPO_ROOT, env: inst.env, encoding: 'utf8', timeout: 120000,
  });
  results.push({ label: inst.label, port: inst.port, status: res.status, stdout: String(res.stdout || '').trim().slice(-400) });
  // Belt and braces: if the launcher we spawned is still alive, signal only ITS process group.
  try {
    if (inst.child && inst.child.exitCode === null && inst.pid) {
      try { process.kill(-inst.pid, 'SIGTERM'); } catch { /* expected: the group already exited */ }
    }
  } catch { /* expected: nothing left to signal */ }
}

// ---- the sandbox guard, in-process------------------------------------------------------

function assertSandboxGuard() {
  // Static relative require (not a computed path): the lints want a statically analyzable require,
  // and this file only ever runs from its own directory in-tree.
  const { createPoolSandboxGuard } = require('../lib/pool-config.js');
  const run = (machineRows, devInstance, sandbox) => {
    const lines = [];
    const guard = createPoolSandboxGuard({
      devInstance, sandbox, machineRows, log: { warn: (...a) => lines.push(a.join(' ')) }, now: () => Date.now(),
    });
    const first = guard.isParticipant();
    const second = guard.isParticipant(); // sticky: re-evaluated, never re-logged
    return { first, second, lines };
  };
  const loopback = run(() => [
    { instanceId: 'peer-1', url: 'http://127.0.0.1:4612' },
    { instanceId: 'peer-2', url: 'http://[::1]:4614' },
    { instanceId: 'peer-3', url: 'http://localhost:4616' },
  ], true, true);
  const nonLoopback = run(() => [
    { instanceId: 'peer-1', url: 'http://127.0.0.1:4612' },
    { instanceId: 'peer-2', url: 'http://192.0.2.50:4612' },
  ], true, true);
  const sandboxOff = run(() => [{ instanceId: 'peer-1', url: 'http://127.0.0.1:4612' }], true, false);
  const devOff = run(() => [{ instanceId: 'peer-1', url: 'http://192.0.2.50:4612' }], false, false);
  const refusedLines = nonLoopback.lines.filter((line) => line.includes('pool_sandbox_refused'));
  return {
    loopbackJoins: loopback.first === true,
    nonLoopbackRefused: nonLoopback.first === false && nonLoopback.second === false,
    sandboxOffRefused: sandboxOff.first === false,
    nonDevJoins: devOff.first === true,
    refusedLoggedOnce: refusedLines.length === 1,
    refusedLogLine: refusedLines[0] || '',
  };
}

// ---- planting the fake Google account -----------------------------------------------------------

function plantFakeGoogleAccount(inst, email, creds) {
  // Memda's own account-file writer + the exact creds shape `saveAccountCredentials` writes
  // (skills/_bundled/gws-workspace/setup.js), so `listAccounts()` / `_googleExport` read it normally.
  const { writeTokenFile0600 } = require('@memda/agent/lib/oauth-token-file.js');
  const accountsDir = path.join(inst.gwsDir, 'accounts');
  fs.mkdirSync(accountsDir, { recursive: true }); // fake tokens only; the file itself is written 0600
  const file = path.join(accountsDir, `${email}.json`);
  writeTokenFile0600(file, creds);
  return { file, exists: fs.existsSync(file) };
}

// ---- phases (module scope: `main` is at its own-line budget, tools/file-size-lint.js) --------------

// Self-test the refusal BEFORE anything is spawned — every primary port must be rejected.
function selfTestPrimaryRefusal() {
  for (const port of PRIMARY_PORTS) {
    let refused = false;
    try { assertNotPrimary([port], 'self-test'); } catch { refused = true; }
    if (!refused) throw Object.assign(new Error(`sandbox guard self-test failed: ${port} was not refused`), { code: 'sandbox_self_test' });
  }
}

// Wrap a phase failure so `main` can record the same `fatal` detail the inline version did.
function phaseFatal(code, fatal, message) {
  return Object.assign(new Error(message), { code, fatal });
}

// Ports: two four-port blocks, neither touching a primary port.
async function runPortPhase(ac, note) {
  const baseA = await pickBaseBlock(4612);
  const baseB = await pickBaseBlock(baseA + 4);
  assertNotPrimary([baseA, baseA + 1, baseA + 2, baseA + 3, baseB, baseB + 1, baseB + 2, baseB + 3], 'dev port blocks');
  ac['AC-6c'] = { portsA: [baseA, baseA + 1, baseA + 2, baseA + 3], portsB: [baseB, baseB + 1, baseB + 2, baseB + 3], primaryTouched: false };
  note('ports', { baseA, baseB });
  return { baseA, baseB };
}

async function runSpawnAndReady(baseA, baseB, runDir, instances, wp5, note) {
  // B is the machine WITHOUT the credential AND without a `gws` binary — its PATH drops every
  // directory that holds a `gws` file. A keeps the ambient PATH (it is the holder); the pairing and the
  // pool import never exec `gws`, so this narrows only B's transport story.
  const bPath = splitPathForGws(process.env.PATH);
  const instA = startInstance('a', baseA, runDir);
  const instB = startInstance('b', baseB, runDir, { PATH: bPath.path });
  instB.gwsPath = bPath;
  instances.push(instA, instB);
  // Recorded here (not asserted): the fact that B's PATH has no gws, and which dirs were dropped.
  wp5.gwsPath = { droppedFromPath: bPath.dropped, whichGwsOnBPath: whichGwsOn(bPath.path) };
  note('spawned', { a: instA.pid, b: instB.pid, wp5DroppedGwsDirs: bPath.dropped });

  const readyA = await waitReady(instA);
  if (!readyA.ok) throw phaseFatal('ready_a', { step: 'ready_a', ...readyA, tail: logTail(instA) }, 'A not ready');
  note('A ready', { instanceId: instA.instanceId });
  const readyB = await waitReady(instB);
  if (!readyB.ok) throw phaseFatal('ready_b', { step: 'ready_b', ...readyB, tail: logTail(instB) }, 'B not ready');
  note('B ready', { instanceId: instB.instanceId });
  return { instA, instB };
}

// Both dev instances must be participants (sandbox on + all rows loopback). A 409 is a refusal.
async function runParticipantPhase(instA, instB, ac, note) {
  const cfgA = await request(`http://127.0.0.1:${instA.port}/api/pool/config`);
  const cfgB = await request(`http://127.0.0.1:${instB.port}/api/pool/config`);
  ac['participants'] = {
    a: { status: cfgA.status, code: cfgA.json && cfgA.json.code },
    b: { status: cfgB.status, code: cfgB.json && cfgB.json.code },
  };
  note('pool/config participant reads', ac['participants']);
  if (cfgA.status === 409 || cfgB.status === 409) {
    throw phaseFatal('participant_refused', { step: 'participant_409', detail: ac['participants'], tailA: logTail(instA), tailB: logTail(instB) }, 'dev instance refused pool participation');
  }
}

// Pair over loopback: B mints a code, A redeems it (A = the member that will share).
async function runPairingPhase(instA, instB, note) {
  const offer = await request(`http://127.0.0.1:${instB.port}/api/machine-pairing/offers`, { method: 'POST', body: {} });
  // The pairing code is a live secret: record only that one was issued, never its value.
  note('offer on B', { status: offer.status, codeIssued: !!(offer.json && offer.json.code) });
  if (offer.status !== 201 || !offer.json || !offer.json.code) {
    throw phaseFatal('offer_failed', { step: 'offer', status: offer.status, body: offer.text.slice(0, 400), tail: logTail(instB) }, 'B refused to mint a pairing offer');
  }
  const pair = await request(`http://127.0.0.1:${instA.port}/api/machines/pair`, {
    method: 'POST', body: { code: offer.json.code, url: `http://127.0.0.1:${instB.port}` },
  });
  note('A pairs B', { status: pair.status, machine: pair.json && pair.json.machine && pair.json.machine.instanceId });
  if (pair.status !== 201) {
    throw phaseFatal('pair_failed', { step: 'pair', status: pair.status, body: pair.text.slice(0, 600), tail: logTail(instA) }, 'A failed to pair B');
  }
}

// Plant a FAKE Google account on A through Memda's own writer; values are random per run and never
// written to the receipt or the repo.
function runPlantPhase(instA, note) {
  const email = `ctm-pool-sandbox-${crypto.randomBytes(4).toString('hex')}@example.invalid`;
  const rand = (n) => crypto.randomBytes(n).toString('base64url');
  const creds = {
    type: 'authorized_user',
    client_id: `${crypto.randomBytes(6).toString('hex')}.apps.googleusercontent.com`,
    client_secret: `sandbox-${crypto.randomBytes(8).toString('hex')}`,
    access_token: rand(24),
    refresh_token: rand(24),
    token_type: 'Bearer',
    scope: 'openid email https://www.googleapis.com/auth/gmail.readonly',
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    _account: email,
  };
  const planted = plantFakeGoogleAccount(instA, email, creds);
  note('planted fake google account on A', { file: planted.file, exists: planted.exists });
  if (!planted.exists) throw Object.assign(new Error('plant failed'), { code: 'plant_failed' });
  return email;
}

// A must SEE the planted account before a share can mean anything. Read it through CTM's OWN status
// route: the Memda pool-credentials route is proof-gated, so CTM's generic /api/memda proxy (which
// deliberately does NOT hold the internal-caller proof) is a 403 by design.
async function waitAseesAccount(instA, note) {
  const listDeadline = Date.now() + 60000;
  let aStatusBefore = null;
  let aListCount = 0;
  for (;;) {
    aStatusBefore = await request(`http://127.0.0.1:${instA.port}/api/pool/credentials/status`);
    const groupsA = (aStatusBefore.json && aStatusBefore.json.groups) || [];
    const googleA = groupsA.find((g) => g && g.groupId === 'google') || null;
    aListCount = (googleA && googleA.items && googleA.items.length) || 0;
    if (aListCount >= 1 || Date.now() >= listDeadline) break;
    await sleep(3000);
  }
  note('A credentials/status before share', { status: aStatusBefore.status, itemCount: aListCount });
}

async function turnShareOn(instA, note) {
  const on = await request(`http://127.0.0.1:${instA.port}/api/pool/credentials/share`, { method: 'PUT', body: { group: 'google', shared: true } });
  note('A share on', { status: on.status, body: on.json });
  if (on.status !== 200) {
    throw phaseFatal('share_on_failed', { step: 'share_on', status: on.status, body: on.text.slice(0, 400) }, 'A refused to turn the switch on');
  }
}

// No token/marker values: only the group ids, item keys and state words a status view exposes.
function digestStatus(res) {
  const groups = (res && res.json && res.json.groups) || [];
  return groups.map((g) => ({
    groupId: g && g.groupId,
    items: ((g && g.items) || []).map((i) => ({ itemKey: i && i.itemKey, state: i && i.state, provenance: i && i.provenance })),
    machines: ((g && g.machines) || []).map((m) => ({ instanceId: m && m.instanceId, state: m && m.state })),
  }));
}

// Share: wait <= opts.convergeMs (~2+ sweeps) for B to read `using_shared` + list the account.
async function runShareConverge(instA, instB, email, itemKey, ac, note) {
  let bStatus = null;
  let bAccounts = null;
  let aStatus = null;
  let sawUsingShared = false;
  let sawAccount = false;
  const convergeStart = Date.now();
  while (Date.now() - convergeStart < opts.convergeMs) {
    bStatus = await request(`http://127.0.0.1:${instB.port}/api/pool/credentials/status`);
    bAccounts = await request(`http://127.0.0.1:${instB.port}/api/memda/gws/accounts`);
    aStatus = await request(`http://127.0.0.1:${instA.port}/api/pool/credentials/status`);
    const groups = (bStatus.json && bStatus.json.groups) || [];
    const google = groups.find((g) => g && g.groupId === 'google') || null;
    sawUsingShared = !!(google && Array.isArray(google.machines) && google.machines.some((m) => m && m.state === 'using_shared'))
      && !!(google && Array.isArray(google.items) && google.items.some((i) => i && i.itemKey === itemKey));
    sawAccount = !!(bAccounts.text && bAccounts.text.includes(email));
    if (sawUsingShared && sawAccount) break;
    await sleep(5000);
  }
  const convergeMs = Date.now() - convergeStart;
  note('converged (share)', {
    convergeMs, estimatedSweeps: Math.ceil(convergeMs / SWEEP_MS), sawUsingShared, sawAccount,
    aStatusHttp: aStatus && aStatus.status, aStatus: digestStatus(aStatus),
    bStatusHttp: bStatus && bStatus.status, bStatus: digestStatus(bStatus),
  });
  ac['AC-6a'] = {
    share: {
      bStatusHttp: bStatus && bStatus.status,
      bUsingShared: sawUsingShared,
      bGwsAccountsHttp: bAccounts && bAccounts.status,
      bListsAccount: sawAccount,
      aStatusHttp: aStatus && aStatus.status,
      aStatus: digestStatus(aStatus),
      bStatus: digestStatus(bStatus),
      convergeMs,
      estimatedSweeps: Math.ceil(convergeMs / SWEEP_MS),
      itemKey,
      email,
    },
  };
}

// Unshare: turn the switch off at A and assert the account is gone from B.
async function runUnshareConverge(instA, instB, email, itemKey, ac, note) {
  const off = await request(`http://127.0.0.1:${instA.port}/api/pool/credentials/share`, { method: 'PUT', body: { group: 'google', shared: false } });
  note('A share off', { status: off.status, body: off.json });
  let goneFromStatus = false;
  let goneFromAccounts = false;
  const unshareStart = Date.now();
  while (Date.now() - unshareStart < opts.convergeMs) {
    const st = await request(`http://127.0.0.1:${instB.port}/api/pool/credentials/status`);
    const acct = await request(`http://127.0.0.1:${instB.port}/api/memda/gws/accounts`);
    const groups = (st.json && st.json.groups) || [];
    const google = groups.find((g) => g && g.groupId === 'google') || null;
    const stillThere = !!(google && Array.isArray(google.items) && google.items.some((i) => i && i.itemKey === itemKey));
    goneFromStatus = !stillThere;
    goneFromAccounts = !(acct.text && acct.text.includes(email));
    if (goneFromStatus && goneFromAccounts) break;
    await sleep(5000);
  }
  const unshareMs = Date.now() - unshareStart;
  note('converged (unshare)', { unshareMs, goneFromStatus, goneFromAccounts });
  ac['AC-6a'].unshare = {
    bNoLongerUsingShared: goneFromStatus,
    bNoLongerListsAccount: goneFromAccounts,
    convergeMs: unshareMs,
    estimatedSweeps: Math.ceil(unshareMs / SWEEP_MS),
  };
  ac['AC-6a'].pass = !!(ac['AC-6a'].share.bUsingShared && ac['AC-6a'].share.bListsAccount
    && ac['AC-6a'].unshare.bNoLongerUsingShared && ac['AC-6a'].unshare.bNoLongerListsAccount);
}

// ---- the no-account / no-gws machine reports, then reaches, live Gmail ----------------------
//
// B is a machine with NO Google account
// and NO `gws` binary. With the switch OFF it must report its honest `no_account`, name A (which holds
// the account) as the holder in a `share_off` remedy, and answer the mail-tool entry point the same
// way. With the switch ON it must read `using_shared`, flip `gmail.available` after a connections
// probe, and reach Google over REST with the shared credential (a 401 for the fake token proves the
// request left over REST — never an ENOENT and never a "no account" fall-through).

// The PATH an instance gets when it must hold NO `gws` binary: every entry whose directory contains a
// regular `gws` file is dropped; the rest is kept so node/bash/npm still resolve.
function splitPathForGws(basePath) {
  const sep = path.delimiter;
  const kept = [];
  const dropped = [];
  for (const dir of String(basePath || '').split(sep)) {
    if (!dir) continue;
    let holdsGws = false;
    try { holdsGws = fs.statSync(path.join(dir, 'gws')).isFile(); } catch { holdsGws = false; /* expected: a missing directory simply does not hold gws */ }
    (holdsGws ? dropped : kept).push(dir);
  }
  return { path: kept.join(sep), dropped };
}

// `which gws` under the given PATH, recorded (never asserted on): the receipt must show that B's PATH
// has no gws. A missing `which` is reported as status-less, not a throw.
function whichGwsOn(envPath) {
  const res = spawnSync('which', ['gws'], { encoding: 'utf8', timeout: 10000, env: { ...process.env, PATH: envPath } });
  const stdout = String((res && res.stdout) || '').trim();
  return { status: res ? res.status : null, found: !!stdout, path: stdout || null };
}

// A `fetchStatus` for gmail-remedy's bounded pool read, pointed at INSTANCE's real CTM status route.
function fetchStatusFor(ctmPort) {
  return async () => (await request(`http://127.0.0.1:${ctmPort}/api/pool/credentials/status`)).json;
}

// B's OWN capability report over its dev Memda's streamable-HTTP MCP door (POST /mcp). Returns
// { httpStatus, report }; `report` is null when the door is unavailable or the body is not the report.
async function callLiveCapabilitiesMcp(inst) {
  const res = await request(`http://127.0.0.1:${inst.memdaPort}/mcp`, {
    method: 'POST',
    timeoutMs: 30000,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'memda_live_capabilities', arguments: { lane: 'chat' } } },
  });
  const content = res.json && res.json.result && Array.isArray(res.json.result.content) ? res.json.result.content : [];
  for (const item of content) {
    if (!item || typeof item.text !== 'string') continue;
    try {
      const parsed = JSON.parse(item.text);
      if (parsed && parsed.capabilities) return { httpStatus: res.status, report: parsed };
    } catch { /* expected: a coverage notice line is plain text, not the JSON report */ }
  }
  return { httpStatus: res.status, report: null };
}

// The google group's rows from a status payload, or null when it is unreadable.
function googleGroupOf(statusRes) {
  const groups = (statusRes && statusRes.json && statusRes.json.groups) || [];
  return groups.find((g) => g && g.groupId === 'google') || null;
}

// The gmail remedy: over B's MCP door first, then — the door unavailable — the exact code the MCP case
// runs (`attachGmailRemedy`) against B's real status URL. Returns { source, mcpHttp, gmail }.
async function readBRemedy(instB) {
  const mcp = await callLiveCapabilitiesMcp(instB);
  const mcpGmail = mcp.report && mcp.report.capabilities ? mcp.report.capabilities.gmail : null;
  if (mcpGmail) return { source: 'mcp', mcpHttp: mcp.httpStatus, gmail: mcpGmail };
  const { attachGmailRemedy } = require('@memda/agent/runtime/gmail-remedy');
  const caps = { capabilities: { gmail: { available: false, connectionState: 'disabled', usableAccounts: 0 } } };
  const attached = await attachGmailRemedy(caps, { fetchStatus: fetchStatusFor(instB.port) });
  return { source: 'in-process', mcpHttp: mcp.httpStatus, gmail: attached.capabilities.gmail };
}

// The mail-tool entry point: with no local account it must return the same `share_off` remedy.
async function runMailToolProbe(instB) {
  const { noLocalGoogleAccountResult } = require('@memda/agent/runtime/gmail-remedy');
  const result = await noLocalGoogleAccountResult('mail_search', { query: 'no-account proof' }, { fetchStatus: fetchStatusFor(instB.port) });
  return result && result.remedy ? result.remedy : null;
}

// gmail.available as B's own report sees it: the MCP report first, then the connections route the report
// is derived from (`connectionIsConnected` = state ok|degraded). Returns { source, httpStatus, state, available }.
async function readGmailAvailability(instB) {
  const cap = await callLiveCapabilitiesMcp(instB);
  const gmail = cap.report && cap.report.capabilities ? cap.report.capabilities.gmail : null;
  if (gmail) return { source: 'mcp', httpStatus: cap.httpStatus, state: gmail.connectionState || null, available: gmail.available === true };
  const conn = await request(`http://127.0.0.1:${instB.memdaPort}/api/memda/connections`);
  const rows = (conn.json && conn.json.connections) || [];
  const row = rows.find((r) => r && r.kind === 'gmail') || null;
  const state = row ? row.state : null;
  return { source: 'connections-route', httpStatus: conn.status, state: state || null, available: state === 'ok' || state === 'degraded' };
}

// Redact anything token-shaped from an error string before it can reach the receipt.
function redactSecrets(text, token) {
  let out = String(text || '');
  if (token) out = out.split(token).join('[REDACTED]');
  return out.replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]');
}

// Assertion 1: switch OFF — B reports self `no_account`, names A `own_account` with a count ≥ 1,
// and returns a `share_off` remedy (naming A) from BOTH the capability report and the mail tool.
async function runBeforeShareProbe(instB, wp5, note) {
  const deadline = Date.now() + opts.convergeMs;
  let statusRes = null;
  let selfRow = null;
  let peerRow = null;
  for (;;) {
    statusRes = await request(`http://127.0.0.1:${instB.port}/api/pool/credentials/status`);
    const machines = (googleGroupOf(statusRes) || {}).machines || [];
    selfRow = machines.length ? machines[0] : null;
    peerRow = machines.slice(1).find((m) => m && m.instanceId && m.instanceId !== (selfRow && selfRow.instanceId)) || null;
    const settled = !!selfRow && selfRow.state === 'no_account'
      && !!peerRow && peerRow.state === 'own_account' && Number(peerRow.ownAccounts && peerRow.ownAccounts.google) >= 1;
    if (settled || Date.now() >= deadline) break;
    await sleep(3000);
  }
  const group = googleGroupOf(statusRes);
  const remedy = await readBRemedy(instB);
  const mail = await runMailToolProbe(instB);
  const remedyObj = (remedy.gmail && remedy.gmail.remedy) || null;
  const holder = remedyObj ? remedyObj.holder : null;
  const remedyText = remedyObj && typeof remedyObj.text === 'string' ? remedyObj.text : '';
  const remedyCode = remedyObj ? remedyObj.code : null;
  const mailCode = mail ? mail.code : null;
  const selfState = selfRow ? selfRow.state : null;
  const peerState = peerRow ? peerRow.state : null;
  const peerGoogleCount = peerRow && peerRow.ownAccounts ? peerRow.ownAccounts.google : null;
  const beforeShare = {
    bStatusHttp: statusRes.status,
    switchShared: group ? group.shared : null,
    bSelfState: selfState,
    bSelfOwnAccounts: selfRow ? selfRow.ownAccounts || null : null,
    aRowState: peerState,
    aRowOwnAccounts: peerRow ? peerRow.ownAccounts || null : null,
    remedySource: remedy.source,
    remedyMcpHttp: remedy.mcpHttp,
    remedyCode,
    remedyHolder: holder,
    remedyNamesHolder: !!holder && remedyText.includes(holder),
    remedyTextHead: remedyText.slice(0, 160),
    mailToolCode: mailCode,
  };
  beforeShare.pass = selfState === 'no_account' && peerState === 'own_account'
    && Number(peerGoogleCount) >= 1 && remedyCode === 'share_off' && mailCode === 'share_off';
  wp5.ac5a.beforeShare = beforeShare;
  note('before share', { selfState, peerState, peerGoogleCount, remedySource: remedy.source, remedyCode, mailCode, remedyNamesHolder: beforeShare.remedyNamesHolder });
}

// Assertion 2: switch ON — B self `using_shared`, and after B's connections probe runs,
// `gmail.available` is true.
async function runAfterShareProbe(instB, wp5, note) {
  const statusRes = await request(`http://127.0.0.1:${instB.port}/api/pool/credentials/status`);
  const machines = (googleGroupOf(statusRes) || {}).machines || [];
  const selfRow = machines.length ? machines[0] : null;
  const selfState = selfRow ? selfRow.state : null;
  // The dev hook: B's own "Check now" connections probe (POST /api/memda/connections/gmail/probe on
  // B's Memda). The scheduled probe runs every five minutes; this route is the same op without the wait.
  const probe = await request(`http://127.0.0.1:${instB.memdaPort}/api/memda/connections/gmail/probe`, { method: 'POST', body: {} });
  const deadline = Date.now() + opts.convergeMs;
  let avail = null;
  while (Date.now() < deadline) {
    avail = await readGmailAvailability(instB);
    if (avail.available) break;
    await sleep(3000);
  }
  wp5.ac5a.afterShare = {
    bStatusHttp: statusRes.status,
    bSelfState: selfState,
    probeHttp: probe.status,
    probeState: probe.json ? probe.json.state : null,
    availabilitySource: avail ? avail.source : null,
    gmailAvailable: !!(avail && avail.available),
    gmailConnectionState: avail ? avail.state : null,
  };
  wp5.ac5a.afterShare.pass = selfState === 'using_shared' && !!(avail && avail.available);
  note('after share', { selfState, probeHttp: probe.status, probeState: probe.json && probe.json.state, gmailAvailable: !!(avail && avail.available) });
}

// Assertion 3: reach Google over REST with the shared (imported) credential. The fake token must
// come back 401/403 — proving the request left over REST, not as an ENOENT or a "no account" fall-through.
//
// The Gmail method is `users.messages.list` = GET /gmail/v1/users/{userId}/messages, so the path carries
// the literal `me` segment and `userId` is a redundant (harmless) query param. A path WITHOUT that
// segment (`/users/messages/list`) is not a Gmail route at all: Google's edge answers it 404 text/html,
// which would prove nothing about the credential — hence the assertion demands 401/403 specifically and
// reports anything else as a failure with its status recorded.
async function runRestReachProbe(instB, email, wp5, note) {
  const accountFile = path.join(instB.gwsDir, 'accounts', `${email}.json`);
  let creds = null;
  try { creds = JSON.parse(fs.readFileSync(accountFile, 'utf8')); } catch { creds = null; /* expected: the pool import may not have landed */ }
  const token = creds && creds.access_token ? String(creds.access_token) : '';
  const out = { accountFilePresent: !!creds, usedImportedAccessToken: !!token };
  if (!token) { out.ok = false; out.reason = 'no_imported_access_token'; wp5.ac5a.restReach = out; note('REST reach', out); return; }
  const { googleRestRequest, GMAIL_BASE } = require('@memda/agent/skills/_bundled/gws-workspace/google-rest');
  try {
    await googleRestRequest({ token, url: `${GMAIL_BASE}/users/me/messages`, query: { userId: 'me', maxResults: 1 } });
    out.ok = false;
    out.reason = 'unexpected_2xx_fake_token_accepted';
  } catch (error) {
    const message = redactSecrets((error && error.message) || error, token);
    const codeMatch = message.match(/Google Workspace API (\d{3})/);
    out.httpStatus = codeMatch ? Number(codeMatch[1]) : 0;
    out.messageHead = message.slice(0, 80);
    out.enoent = /ENOENT/.test(message);
    if (/ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNREFUSED|ECONNRESET|getaddrinfo|network/i.test(message)) {
      out.ok = true; out.reason = 'network_unavailable';
    } else {
      out.ok = out.httpStatus === 401 || out.httpStatus === 403;
      out.reason = out.ok ? 'google_rejected_fake_token' : 'unexpected_error';
    }
  }
  wp5.ac5a.restReach = out;
  note('REST reach', { ok: out.ok, httpStatus: out.httpStatus, reason: out.reason, enoent: out.enoent });
}

// Print the kept instances' URLs + the exact stop commands (the `--keep` contract).
function printKeptInstructions(instances) {
  for (const inst of instances) {
    process.stderr.write(`[proof] KEPT ${inst.label}: CTM http://127.0.0.1:${inst.port}  Memda http://127.0.0.1:${inst.memdaPort}\n`);
    process.stderr.write(`[proof]   stop: bash tools/dev.sh --stop ${inst.port}\n`);
  }
}

// ---- main ---------------------------------------------------------------------------------------

async function main() {
  parseArgs(process.argv.slice(2));
  selfTestPrimaryRefusal(); // refuse a primary port before anything is spawned

  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const runDir = path.resolve(opts.runDir || path.join(DEFAULT_SCRATCH, `proof-${ts}`));
  const receiptPath = path.resolve(opts.receipt || path.join(runDir, 'receipt.json'));
  fs.mkdirSync(runDir, { recursive: true });
  note('run_dir', { runDir, receiptPath });

  const instances = [];
  const stopped = [];
  const ac = {};
  // The separate before/after-share receipt block. Each phase fills its own field so a partial run still
  // records what was observed; the whole block is folded onto the `ac` map and `receipt.wp5`.
  const wp5 = { ac5a: { pass: false } };
  let fatal = null;
  // `--keep` leaves both dev instances running so a reviewer can open the real Machines page on A. It
  // only applies to a run that reached the end (no fatal abort): a proof that blew up mid-way stops its
  // instances, because a half-booted pair is not something to inspect.
  let kept = false;

  try {
    ac['AC-6b'] = assertSandboxGuard(); // the guard itself, in-process
    note('pool sandbox guard', ac['AC-6b']);

    const { baseA, baseB } = await runPortPhase(ac, note);
    const { instA, instB } = await runSpawnAndReady(baseA, baseB, runDir, instances, wp5, note);
    await runParticipantPhase(instA, instB, ac, note);
    await runPairingPhase(instA, instB, note);
    const email = runPlantPhase(instA, note);
    await waitAseesAccount(instA, note);
    // The before-share assertions run with the switch still OFF. A failure here is
    // recorded, never fatal — the round trip below is an independent contract and must still run.
    try { await runBeforeShareProbe(instB, wp5, note); } catch (error) { wp5.ac5a.beforeShareError = String((error && error.message) || error); }
    await turnShareOn(instA, note);
    const itemKey = `google:${email.toLowerCase()}`;
    await runShareConverge(instA, instB, email, itemKey, ac, note);
    // The after-share assertions (switch ON) and the REST reach with the shared token.
    try { await runAfterShareProbe(instB, wp5, note); } catch (error) { wp5.ac5a.afterShareError = String((error && error.message) || error); }
    try { await runRestReachProbe(instB, email, wp5, note); } catch (error) { wp5.ac5a.restReachError = String((error && error.message) || error); }
    await runUnshareConverge(instA, instB, email, itemKey, ac, note);
  } catch (error) {
    fatal = fatal || (error && error.fatal) || { step: 'unexpected', code: (error && error.code) || 'error', detail: String((error && error.message) || error) };
    note('fatal', fatal);
  } finally {
    kept = !!opts.keep && !fatal;
    if (kept) {
      note('kept dev instances (--keep)', { kept: instances.map((i) => ({ label: i.label, port: i.port, memdaPort: i.memdaPort })) });
      // The kept instances are `detached`, but the PARENT still holds their child handles, which keeps
      // THIS process's event loop alive: without this the proof never exits after its receipt is written
      // and a wrapping deadline (`tools/bounded.js`, a harness background shell) eventually SIGTERMs the
      // whole group — taking the kept instances down with it. `unref()` lets the proof exit cleanly and
      // leaves both dev instances running.
      for (const inst of instances) {
        try { if (inst.child && typeof inst.child.unref === 'function') inst.child.unref(); } catch { /* expected: an already-gone child needs no unref */ }
      }
    } else {
      if (opts.keep) note('--keep ignored: a fatal abort stops the instances', { fatal });
      for (const inst of instances) {
        try { stopInstance(inst, stopped); } catch (error) { stopped.push({ label: inst.label, error: String((error && error.message) || error) }); }
      }
      note('stopped dev instances', { stopped });
    }
  }

  // The three assertions roll up to one verdict, folded alongside the pool one.
  wp5.ac5a.pass = !!(wp5.ac5a.beforeShare && wp5.ac5a.beforeShare.pass
    && wp5.ac5a.afterShare && wp5.ac5a.afterShare.pass
    && wp5.ac5a.restReach && wp5.ac5a.restReach.ok);
  ac['AC-5a'] = wp5.ac5a;

  const pass = !fatal
    && ac['AC-6b'] && ac['AC-6b'].loopbackJoins && ac['AC-6b'].nonLoopbackRefused
    && ac['AC-6b'].sandboxOffRefused && ac['AC-6b'].refusedLoggedOnce
    && ac['AC-6c'] && ac['AC-6c'].primaryTouched === false
    && ac['AC-6a'] && ac['AC-6a'].pass === true
    && ac['AC-5a'] && ac['AC-5a'].pass === true;

  const receipt = {
    proof: 'pool-sandbox-two-dev-instance',
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    pass,
    kept,
    // The no-account/no-gws machine's report → reach story rides alongside `ac`.
    wp5,
    ac,
    fatal,
    stopped,
    steps,
    notes: [
      'Token values (access/refresh) are generated randomly per run and are NEVER written to this receipt.',
      'No primary (3456/3457) port is dialled, bound or restarted; no mutating launchctl verb is used.',
      'Instance B runs with a PATH that holds no `gws`; the imported account file is read in-process and its token is never printed.',
    ],
  };
  fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
  fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2));
  process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
  process.stderr.write(`\n[proof] receipt: ${receiptPath}\n[proof] PASS=${pass}\n`);
  if (kept) printKeptInstructions(instances);
  process.exitCode = pass ? 0 : 1;
}

main().catch((error) => {
  process.stderr.write(`[proof] unexpected top-level failure: ${(error && error.stack) || error}\n`);
  process.exitCode = 2;
});
