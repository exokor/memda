'use strict';

// Restore resolution and the source gate for one-install-per-CLI.
// The source gate: no launch site may hand a literal agent CLI name to a process-spawning call;
// every launch goes through the CLI cache's resolver. This is a source-text scan: a spawn
// through a variable (e.g. `spawn(cmd, ...)`) is not seen. The allow-list is empty.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const agentCliCache = require('../lib/agent-cli-cache');
const { resolveCliCommand, isCachedAgentPath, getAvailableAgents } = agentCliCache;
const { resolvePublishedCliCommand, prepareLaunchPlan } = require('../lib/launch-plan-worker');
// This tree's bin-directory NAME (`bin` here, `tools` in the OSS export): the custom CLI below lives
// in a PATH-style directory of that name, so the fixture spells no layout segment
// (tools/layout-literal-lint.js).
const { binDirName } = require('@memda/shared/repo-root');
const BIN_DIR = binDirName(__dirname);

const CTM = path.resolve(__dirname, '..');
const MEMDA = path.resolve(CTM, '..', 'agent');
const CALL = /\b(?:pty\.spawn|spawnSync|spawn|execFileSync|execFile|execSync|exec)\s*\(\s*(['"])(?:claude|codex|gemini|opencode|cursor-agent|dsh)\1/;

function jsFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...jsFiles(p));
    else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

const ALLOW = [];

test('no spawn/exec call takes a literal agent CLI name', () => {
  const files = [
    path.join(CTM, 'server.js'),
    ...jsFiles(path.join(CTM, 'server')),
    ...jsFiles(path.join(CTM, 'lib')),
    ...jsFiles(path.join(MEMDA, 'agent-runners')),
    ...jsFiles(path.join(MEMDA, 'llm')),
  ];
  const hits = [];
  for (const file of files) {
    fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      if (CALL.test(line)) hits.push(`${path.relative(CTM, file)}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(hits.filter((h) => !ALLOW.some((a) => h.includes(a))), []);
});


let root;
let cacheFile;
let chosen;
let other;
let custom;
const ENV = () => ({ PATH: [path.dirname(chosen), path.dirname(other)].join(path.delimiter) });

function exe(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'codex');
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(file, 0o755);
  return file;
}

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-restore-res-'));
  chosen = exe(path.join(root, 'chosen'));
  other = exe(path.join(root, 'other'));
  custom = exe(path.join(root, 'custom', BIN_DIR));
  cacheFile = path.join(root, 'agent-cli-cache.json');
  // Real discovery over PATH = chosen:other, so the entry is fresh for that PATH.
  getAvailableAgents({ cacheFile, agents: ['codex'], env: ENV(), extraBinDirs: [] });
});
after(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe('restore of a stored agent CLI path', () => {
  test('isCachedAgentPath: chosen and candidate paths yes, custom path no', () => {
    assert.equal(isCachedAgentPath(chosen, { cacheFile }), true);
    assert.equal(isCachedAgentPath(other, { cacheFile }), true);
    assert.equal(isCachedAgentPath(custom, { cacheFile }), false);
    assert.equal(isCachedAgentPath('codex', { cacheFile }), false);
  });

  test('resolveCliCommand: a stored candidate path resolves to the chosen path', () => {
    assert.equal(resolveCliCommand(other, { cacheFile, agents: ['codex'], env: ENV(), extraBinDirs: [] }), chosen);
  });

  test('resolveCliCommand: a custom absolute path is launched unchanged', () => {
    assert.equal(resolveCliCommand(custom, { cacheFile, agents: ['codex'], env: ENV(), extraBinDirs: [] }), custom);
  });

  test('launch-plan-worker: a stored candidate path resolves via the cache', () => {
    const res = resolvePublishedCliCommand(other, { cliCacheFile: cacheFile }, ENV());
    assert.equal(res.cmd, chosen);
    assert.equal(res.source, 'published-cache');
  });

  test('launch-plan-worker: a custom absolute path stays explicit-path', () => {
    const res = resolvePublishedCliCommand(custom, { cliCacheFile: cacheFile }, ENV());
    assert.deepEqual(res, { cmd: custom, available: true, source: 'explicit-path' });
  });
});

/* ------------------------------------------------------------------------------------------------
 * A session create must re-discover an unavailable agent CLI, and answer `agent_cli_updating`
 * while an install is in flight.
 *
 * The defect: a create resolved the CLI through the READ-ONLY cache reader
 * (getCachedAvailableAgents), which never stats or re-discovers, and the cache file is rewritten
 * only by the boot scan. A host CLI that was missing (or mid-reinstall) at boot therefore refused
 * EVERY create with `launch_cli_unavailable` until the next restart -- and the wait-and-replan
 * window (lib/agent-cli-update-wait.js) only engages on `agent_cli_updating`, which a create could
 * never produce.
 *
 * Hermeticity: every fixture below is a fresh `os.tmpdir()` directory, discovery is pointed at that
 * directory alone (`agentCliOpts: { extraBinDirs: [] }` -- without it agent-cli-cache.js's
 * _extraBinDirs would probe the HOST's ~/.local/bin, /usr/local/bin, /usr/bin and dirname(node),
 * i.e. the real `claude` on a developer box), and the launch spec pins HOME and CLAUDE_CONFIG_DIR
 * into the same temp directory so the Claude folder-trust step writes nothing outside it. No real
 * CLI, no real data home, no sleep.
 * ---------------------------------------------------------------------------------------------- */

const tempRoots = [];
after(() => { for (const dir of tempRoots) fs.rmSync(dir, { recursive: true, force: true }); });

/** A throwaway PATH-style bin directory (named by the tree's own bin-dir name) plus its cache file. */
function cliRoot(prefix = 'ctm-cli-rescan-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  const bin = path.join(dir, BIN_DIR);
  fs.mkdirSync(bin, { recursive: true });
  return { dir, bin, cacheFile: path.join(dir, 'agent-cli-cache.json') };
}

function dropCli(dir, name) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(file, 0o755);
  return file;
}

function cachedAgent(cache, agent) {
  return JSON.parse(fs.readFileSync(cache, 'utf8')).agents[agent];
}

/** A launch spec for a FRESH create: no resume, no session id (so no chrome-door token is minted),
 *  no project config, no skill repair, no MCP readiness wait. */
function createSpec(fix, env, extra = {}) {
  return {
    cmd: 'claude',
    args: [],
    cwd: fix.dir,
    homeDir: fix.dir,
    env,
    cliCacheFile: fix.cacheFile,
    agentCliOpts: { extraBinDirs: [] },
    skipProjectConfig: true,
    skipSkillRepair: true,
    codexTransportGuard: false,
    probeMcpGateway: async () => true,
    probeMemdaMcp: async () => true,
    ...extra,
  };
}

describe('a create re-discovers an unavailable agent CLI', () => {
  test('(a) an entry published unavailable is re-discovered when the CLI appears on PATH', () => {
    const fix = cliRoot();
    const env = { PATH: fix.bin };
    // The boot scan: nothing executable in the temp bin dir, so `claude` is published unavailable.
    getAvailableAgents({ cacheFile: fix.cacheFile, agents: ['claude'], env, extraBinDirs: [] });
    assert.equal(cachedAgent(fix.cacheFile, 'claude').available, false);

    const cli = dropCli(fix.bin, 'claude');
    const res = resolvePublishedCliCommand('claude', { cliCacheFile: fix.cacheFile, agentCliOpts: { extraBinDirs: [] } }, env);

    assert.equal(res.available, true, 'the create re-discovers the CLI instead of trusting the stale cache');
    assert.equal(res.cmd, cli);
    assert.equal(res.source, 'published-cache');
    assert.equal(cachedAgent(fix.cacheFile, 'claude').available, true, 'the cache file is rewritten');
    assert.equal(cachedAgent(fix.cacheFile, 'claude').path, cli);
  });

  test('(d) a FRESH available entry is served from the cache with no re-discovery', () => {
    const fix = cliRoot();
    const env = { PATH: fix.bin };
    const cli = dropCli(fix.bin, 'claude');
    const fingerprint = agentCliCache._statFingerprint(cli);
    // Hand-written with the sentinel detectedAt:1 — a re-discovery would stamp Date.now(), so this
    // is deterministic rather than racing the millisecond clock (a same-ms rewrite would be
    // invisible to an inequality check on a real timestamp).
    fs.writeFileSync(fix.cacheFile, JSON.stringify({
      version: agentCliCache.CACHE_VERSION,
      generatedAt: 1,
      agents: {
        claude: {
          agent: 'claude', bin: 'claude', available: true, path: cli, realpath: fingerprint.realpath,
          pathHash: agentCliCache._pathHash(env.PATH), detectedAt: 1, source: 'path-scan',
          fingerprint, candidates: [{ path: cli, realpath: fingerprint.realpath, preferred: true }],
        },
      },
    }));

    const res = resolvePublishedCliCommand('claude', { cliCacheFile: fix.cacheFile, agentCliOpts: { extraBinDirs: [] } }, env);
    assert.equal(res.available, true);
    assert.equal(res.cmd, cli);
    assert.equal(res.source, 'published-cache');
    assert.equal(cachedAgent(fix.cacheFile, 'claude').detectedAt, 1, 'a fresh entry is a cheap read: no re-discovery, no rewrite');
  });
});

describe('a create blocked mid-reinstall is transient, not a dead end', () => {
  test('(b) npm\'s retired sibling in flight -> blockReason.code is agent_cli_updating', async () => {
    const fix = cliRoot();
    const env = { PATH: fix.bin, HOME: fix.dir, CLAUDE_CONFIG_DIR: path.join(fix.dir, 'claude-config') };
    getAvailableAgents({ cacheFile: fix.cacheFile, agents: ['claude'], env, extraBinDirs: [] });
    const sibling = dropCli(fix.bin, '.claude-Ab12Cd34');

    const plan = await prepareLaunchPlan(createSpec(fix, env));

    assert.equal(plan.blockReason?.code, 'agent_cli_updating');
    assert.equal(plan.blockReason.deterministic, false, 'transient: lib/agent-cli-update-wait.js takes over');
    assert.equal(plan.blockReason.retiredSibling, sibling);
  });

  test('(c) absent with no install in flight -> the unchanged launch_cli_unavailable block', async () => {
    const fix = cliRoot();
    const env = { PATH: fix.bin, HOME: fix.dir, CLAUDE_CONFIG_DIR: path.join(fix.dir, 'claude-config') };
    getAvailableAgents({ cacheFile: fix.cacheFile, agents: ['claude'], env, extraBinDirs: [] });

    const plan = await prepareLaunchPlan(createSpec(fix, env));

    assert.equal(plan.blockReason?.code, 'launch_cli_unavailable');
    assert.equal(plan.blockReason.message, 'The requested agent CLI is not present in the published readiness cache.');
  });
});

/* ------------------------------------------------------------------------------------------------
 * A create for an agent the owner turned OFF is refused with the
 * deterministic `agent_disabled` — DISTINCT from `launch_cli_unavailable` and from the transient
 * `agent_cli_updating` — so it is never the "install it" card and never engages the wait-and-replan
 * window. The launcher spawns nothing when `plan.blockReason` is set (server/parts/55-set-deferred.js
 * reports the block and stops), so a blockReason IS the "no process is spawned" contract.
 * ---------------------------------------------------------------------------------------------- */

describe('a create for a turned-off agent is refused with agent_disabled', () => {
  test('an installed-but-disabled CLI blocks with agent_disabled, not launch_cli_unavailable', async () => {
    const fix = cliRoot();
    const env = { PATH: fix.bin, HOME: fix.dir, CLAUDE_CONFIG_DIR: path.join(fix.dir, 'claude-config') };
    // Installed… (so the miss is NOT "not found")
    dropCli(fix.bin, 'claude');
    const spec = createSpec(fix, env, { agentCliOpts: { extraBinDirs: [], disabledAgents: ['claude'] } });

    const plan = await prepareLaunchPlan(spec);

    assert.equal(plan.blockReason?.code, 'agent_disabled');
    assert.notEqual(plan.blockReason.code, 'launch_cli_unavailable');
    assert.equal(plan.blockReason.deterministic, true, 'deterministic: no wait-and-replan, no retry, no spawn');
    assert.match(plan.blockReason.message, /turned off/i);
  });

  test('the same spec WITHOUT the switch launches (the switch is the only difference)', async () => {
    const fix = cliRoot();
    const env = { PATH: fix.bin, HOME: fix.dir, CLAUDE_CONFIG_DIR: path.join(fix.dir, 'claude-config') };
    dropCli(fix.bin, 'claude');

    const plan = await prepareLaunchPlan(createSpec(fix, env));

    assert.equal(plan.blockReason, null, 'an enabled agent is unaffected by the switch');
  });
});

/* ------------------------------------------------------------------------------------------------
 * The launch-plan WORKER THREAD's owner-only admission.
 *
 * The client-config lock owns the Claude folder pre-trust write (lib/claude-folder-trust.js ->
 * packages/agent/lib/client-config-lock), which this file's prepareLaunchPlan() runs in the worker. On win32
 * the lock admits a directory only when it is contained in a root THIS PROCESS verified at boot
 * (packages/shared/platform/secure-fs.js, `assertPrivate`). A worker_thread has its own V8 isolate and
 * therefore its own module registry, so the roots packages/ctm/server.js:17 verified in the
 * parent are invisible inside the worker — every win32 acquire would refuse with `ROOTS_UNVERIFIED`.
 *
 * The fix is the hand-over this describe pins:
 *   (1) a bare worker_thread really does start with an EMPTY root set even while its parent holds
 *       roots — the gap, measured, not asserted from the docs;
 *   (2) a worker that loads lib/launch-plan-worker.js with `workerData.verifiedRoots` adopts exactly
 *       that set (the worker module installs it at load);
 *   (3) createLaunchPlanPool hands the PARENT'S CURRENT set as `workerData` on every spawn, so the
 *       pooled worker production actually uses is the (2) shape, with no icacls/whoami re-run.
 *
 * The tokens passed here are the same `<kind>:<normalized path>` strings the seam stores, and the
 * fixture paths are temp roots that are never created or read: `installVerifiedRoots` only stores
 * them, and nothing in this describe calls `assertPrivate`.
 * ---------------------------------------------------------------------------------------------- */
const { Worker } = require('node:worker_threads');
const { EventEmitter } = require('node:events');
const secureFs = require('@memda/shared/platform/secure-fs.js');
const { createLaunchPlanPool } = require('../lib/launch-plan-pool');

describe('the launch-plan worker adopts the roots its parent verified', () => {
  const LAUNCH_PLAN_WORKER = path.resolve(__dirname, '..', 'lib', 'launch-plan-worker.js');
  // A module SPECIFIER, never a join segment: `require.resolve` keeps the layout name out of the test
  // text (tools/layout-literal-lint.js), and the worker still gets an absolute path to require.
  const SECURE_FS = require.resolve('@memda/shared/platform/secure-fs.js');
  const PARENT_ROOTS = [
    `private:${path.join(os.tmpdir(), 'gap-b-private-root')}`,
    `profile:${path.join(os.tmpdir(), 'gap-b-profile-home')}`,
  ];

  // The worker-side script: load the REAL launch-plan-worker (its module-load hand-over runs), then
  // read the seam's own set back to the parent. Nothing else happens in the child — no request, no
  // lock, no spawn.
  const CHILD_SCRIPT = `
    const { parentPort, workerData } = require('node:worker_threads');
    require(workerData.workerModule);
    const secureFs = require(workerData.secureFsModule);
    parentPort.postMessage({ roots: secureFs.listVerifiedRoots() });
  `;

  function runInWorker(workerData) {
    return new Promise((resolve, reject) => {
      const worker = new Worker(CHILD_SCRIPT, { eval: true, workerData });
      const settle = (fn, value) => {
        clearTimeout(timer);
        Promise.resolve(worker.terminate()).then(() => fn(value), () => fn(value));
      };
      const timer = setTimeout(() => {
        settle(reject, new Error('worker did not answer within 30s'));
      }, 30_000);
      if (typeof timer.unref === 'function') timer.unref();
      worker.once('message', (message) => settle(resolve, message.roots));
      worker.once('error', (error) => settle(reject, error));
    });
  }

  before(() => {
    secureFs.resetVerifiedRoots();
    secureFs.installVerifiedRoots(PARENT_ROOTS);
    assert.ok(secureFs.listVerifiedRoots().length >= 2, 'the parent process holds verified roots');
  });
  after(() => { secureFs.resetVerifiedRoots(); });

  test('(1) a bare worker_thread starts with an EMPTY root set — the isolate gap, measured', async () => {
    const roots = await runInWorker({ workerModule: LAUNCH_PLAN_WORKER, secureFsModule: SECURE_FS });
    assert.deepEqual(roots, [], 'no hand-over -> the worker sees none of the roots its parent verified');
  });

  test('(2) loading launch-plan-worker.js with workerData.verifiedRoots adopts exactly that set', async () => {
    const handed = [...PARENT_ROOTS];
    const roots = await runInWorker({
      workerModule: LAUNCH_PLAN_WORKER,
      secureFsModule: SECURE_FS,
      verifiedRoots: handed,
    });
    assert.deepEqual([...roots].sort(), [...handed].sort());
  });

  test('(2b) a malformed hand-over token is ignored (cannot widen admission)', async () => {
    const roots = await runInWorker({
      workerModule: LAUNCH_PLAN_WORKER,
      secureFsModule: SECURE_FS,
      verifiedRoots: [...PARENT_ROOTS, 'bogus:/tmp/nope', '', null, 'private:', 42],
    });
    assert.deepEqual([...roots].sort(), [...PARENT_ROOTS].sort());
  });

  test('(3) createLaunchPlanPool passes the parent\'s current set as workerData on every spawn', async () => {
    const spawned = [];
    class RecordingWorker extends EventEmitter {
      constructor(workerPath, options) {
        super();
        spawned.push({ workerPath, options });
        setImmediate(() => this.emit('online'));
      }
      unref() {}
      postMessage() {}
      async terminate() { return 0; }
    }

    const pool = createLaunchPlanPool({ WorkerImpl: RecordingWorker, requestTimeoutMs: 50 });
    try {
      assert.ok(spawned.length >= 1, 'a worker is started at pool creation');
      assert.ok(spawned[0].options && spawned[0].options.workerData, 'the spawn carries workerData');
      for (const entry of spawned) {
        assert.deepEqual(
          [...entry.options.workerData.verifiedRoots].sort(),
          [...secureFs.listVerifiedRoots()].sort(),
          'every spawn hands over the parent\'s current verified set',
        );
      }
      assert.ok(spawned[0].options.workerData.verifiedRoots.length >= 2, 'and it is not empty');
      // The pool still points at the real worker module (nothing here re-routes production).
      assert.equal(spawned[0].workerPath, LAUNCH_PLAN_WORKER);
    } finally {
      await pool.close();
    }
  });
});
