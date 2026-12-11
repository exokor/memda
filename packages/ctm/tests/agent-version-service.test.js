'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const svc = require('../lib/agent-version-service');
const { waitFor } = require('../../../tools/wait-for');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const au = require('../lib/agent-auto-update');
const { createJobRunner } = require('../lib/agent-upgrade-jobs');
const { refreshOutdatedHooks } = require('../lib/agent-hooks-boot-prune');
const { createAgentAutoUpdateRuntime } = require('../lib/agent-auto-update-runtime');
const SERVER = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

// Everything here is hermetic: fake CLI cache, fake registry, fake exec/spawn, and fake
// filesystem probes. Nothing touches the real machine's installs or the network.

function entry(p, realpath) {
  return { available: true, stale: false, path: p, realpath: realpath || p };
}

function baseOpts(over) {
  const versions = over.versions || {};
  return {
    availabilityImpl: () => ({ ok: true, agents: over.agents }),
    fetchJsonImpl: async (url) => ({ version: over.latest || '2.0.0', url }),
    fetchTextImpl: async () => '',
    execFileImpl: (command, args, options, cb) => {
      if (command === '/usr/sbin/pkgutil') {
        if (over.pkgutil) cb(null, over.pkgutil, '');
        else cb(new Error('no receipt'), '', '');
        return { stdin: null };
      }
      cb(null, `${versions.current || '1.0.0'}\n`, '');
      return { stdin: null };
    },
    accessImpl: over.accessImpl || (() => {}),
    existsImpl: over.existsImpl || (() => false),
    platform: over.platform || 'darwin',
    arch: over.arch || 'arm64',
    env: { PATH: '/usr/bin' },
    ...(over.extra || {}),
  };
}

async function rowFor(agentId, cli, p, realpath, over = {}) {
  const opts = baseOpts({ ...over, agents: { [cli]: entry(p, realpath) } });
  opts.agentIds = [agentId];
  const status = await svc.checkAgentVersions(opts);
  return { row: status.agents[agentId], status, opts };
}

const denied = () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); };

test('opencode in an npm global prefix upgrades through that prefix, not opencode upgrade', async () => {
  const real = '/opt/homebrew/lib/node_modules/opencode-ai/bin/opencode.exe';
  const { row, status } = await rowFor('opencode', 'opencode', '/opt/homebrew/bin/opencode', real);
  assert.equal(row.installSource, 'npm-global');
  assert.equal(row.upgradeMode, 'npm-global');
  assert.equal(row.canUpgrade, true);
  const plan = svc.buildUpgradePlan('opencode', status);
  assert.equal(plan.command, 'npm');
  assert.deepEqual(plan.args, ['install', '-g', '--prefix', '/opt/homebrew', 'opencode-ai@latest']);
  assert.equal(plan.commandLabel, 'npm install -g --prefix /opt/homebrew opencode-ai@latest');
});

test('npm-global uses <prefix>/bin/npm when it exists', async () => {
  const real = '/opt/homebrew/lib/node_modules/opencode-ai/bin/opencode.exe';
  const { status } = await rowFor('opencode', 'opencode', '/opt/homebrew/bin/opencode', real, {
    existsImpl: (p) => p === '/opt/homebrew/bin/npm',
  });
  assert.equal(svc.buildUpgradePlan('opencode', status).command, '/opt/homebrew/bin/npm');
});

test('scoped npm package derives prefix and scoped package name', async () => {
  const real = '/x/lib/node_modules/@google/gemini-cli/bundle/gemini.js';
  const { status } = await rowFor('gemini-cli', 'gemini', '/x/bin/gemini', real);
  const plan = svc.buildUpgradePlan('gemini-cli', status);
  assert.deepEqual(plan.args, ['install', '-g', '--prefix', '/x', '@google/gemini-cli@latest']);
});

test('homebrew cask install upgrades that cask with the brew of the same prefix', async () => {
  const real = '/opt/homebrew/Caskroom/codex/0.158.0/bin/codex';
  const { row, status } = await rowFor('codex', 'codex', '/opt/homebrew/bin/codex', real, {
    existsImpl: (p) => p === '/opt/homebrew/bin/brew',
  });
  assert.equal(row.installSource, 'homebrew-cask');
  const plan = svc.buildUpgradePlan('codex', status);
  assert.equal(plan.command, '/opt/homebrew/bin/brew');
  assert.deepEqual(plan.args, ['upgrade', '--cask', 'codex']);
  assert.equal(plan.commandLabel, 'brew upgrade --cask codex');
});

test('homebrew formula install upgrades the formula', async () => {
  const real = '/opt/homebrew/Cellar/gemini-cli/1.0.0/bin/gemini';
  const { row, status } = await rowFor('gemini-cli', 'gemini', '/opt/homebrew/bin/gemini', real);
  assert.equal(row.installSource, 'homebrew');
  assert.deepEqual(svc.buildUpgradePlan('gemini-cli', status).args, ['upgrade', 'gemini-cli']);
});

test('codex in its standalone layout self-updates through its own binary', async () => {
  const p = '/Users/example-u/.codex/packages/standalone/current/bin/codex';
  const { row, status } = await rowFor('codex', 'codex', p, p);
  assert.equal(row.installSource, 'self-update');
  const plan = svc.buildUpgradePlan('codex', status);
  assert.equal(plan.command, p);
  assert.deepEqual(plan.args, ['update']);
});

test('opencode in its curl layout upgrades with --method curl so it never prompts', async () => {
  const p = '/Users/example-u/.opencode/bin/opencode';
  const { status } = await rowFor('opencode', 'opencode', p, p);
  const plan = svc.buildUpgradePlan('opencode', status);
  assert.equal(plan.command, p);
  assert.deepEqual(plan.args, ['upgrade', '--method', 'curl']);
  assert.equal(plan.commandLabel, 'opencode upgrade --method curl');
});

test('cursor with no registry keeps self-update', async () => {
  const p = '/Users/example-u/.local/share/cursor-agent/versions/2026.1/cursor-agent';
  const { row, status } = await rowFor('cursor', 'cursor-agent', p, p);
  assert.equal(row.canUpgrade, true);
  assert.equal(svc.buildUpgradePlan('cursor', status).command, p);
});

// ── The DeepSeek Harness definition ──────────────────────────────────────────────
test('dsh takes its latest from the @deepseek-ai/dsh npm registry entry', async () => {
  const real = '/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/lib/bin.cjs';
  const urls = [];
  const { row, status } = await rowFor('dsh', 'dsh', '/opt/homebrew/bin/dsh', real, {
    versions: { current: '0.2.1-rc.5' },
    extra: { fetchJsonImpl: async (url) => { urls.push(url); return { version: '0.2.2' }; } },
  });
  assert.equal(row.available, true);
  assert.equal(row.name, 'DeepSeek Harness');
  assert.equal(row.installedVersion, '0.2.1-rc.5');
  assert.equal(row.latestVersion, '0.2.2');
  assert.equal(row.latestChannel, 'npm-global');
  assert.equal(row.status, 'update_available');
  assert.deepEqual(urls, ['https://registry.npmjs.org/%40deepseek-ai%2Fdsh/latest']);
  const plan = svc.buildUpgradePlan('dsh', status);
  assert.equal(plan.command, 'npm');
  assert.deepEqual(plan.args, ['install', '-g', '--prefix', '/opt/homebrew', '@deepseek-ai/dsh@latest']);
});

test('a `dsh` outside the @deepseek-ai/dsh package is not installed (never probed)', async () => {
  // homebrew/core's `dsh` is "Dancer's shell", an unrelated tool: PATH discovery finds it, and its
  // version must never render as the DeepSeek Harness row.
  const probed = [];
  const { row } = await rowFor('dsh', 'dsh', '/opt/homebrew/bin/dsh', '/opt/homebrew/Cellar/dsh/2.4.0/bin/dsh', {
    extra: {
      execFileImpl: (command, args, options, cb) => {
        probed.push([command].concat(args || []));
        cb(null, 'dsh 2.4.0 (Dancer shell)\n', '');
        return { stdin: null };
      },
    },
  });
  assert.equal(row.available, false);
  assert.equal(row.status, 'missing');
  assert.equal(row.installedVersion, '');
  assert.equal(row.latestVersion, '');
  assert.equal(row.canUpgrade, false);
  assert.deepEqual(probed, [], 'the wrong binary is never run');
});

test('detectInstallSource string contract still works', () => {
  const def = svc.AGENT_DEFINITIONS.codex;
  assert.equal(svc.detectInstallSource(entry('/opt/homebrew/bin/codex', '/opt/homebrew/Caskroom/codex/1/bin/codex'), def), 'homebrew-cask');
  assert.equal(svc.detectInstallSource({ available: false }, def), 'missing');
});

test('root-owned macOS package install is manual, with a command that updates it in place', async () => {
  const p = '/usr/local/bin/codex';
  const pkgutil = 'volume: /\npath: /usr/local/bin/codex\n\npkgid: com.openai.codexcli\npkg-version: 0.156.1\ninstall-time: 1\n';
  const { row, status } = await rowFor('codex', 'codex', p, p, {
    latest: '0.158.0',
    versions: { current: '0.156.1' },
    accessImpl: denied,
    pkgutil,
    existsImpl: () => true,
  });
  assert.equal(row.canUpgrade, false);
  assert.equal(row.hasUpdate, true);
  assert.equal(row.installSource, 'system-pkg');
  assert.equal(row.upgradeMode, 'manual');
  assert.deepEqual(row.manual.managedBy, { kind: 'system-pkg', pkgId: 'com.openai.codexcli', pkgVersion: '0.156.1' });
  assert.match(row.manual.reason, /\/usr\/local\/bin\/codex/);
  assert.match(row.manual.reason, /com\.openai\.codexcli/);
  const cmd = row.manual.commands[0].command;
  assert.match(cmd, /rust-v0\.158\.0/);
  assert.match(cmd, /aarch64-apple-darwin/);
  assert.match(cmd, /sudo install/);
  assert.match(cmd, /for b in codex codex-code-mode-host;/);
  assert.match(cmd, /dest=\/usr\/local\/bin;/);
  assert.match(cmd, /"\$dest\/\$b"/);
  assert.throws(() => svc.buildUpgradePlan('codex', status), (e) => {
    assert.equal(e.message, 'upgrade_requires_manual_step');
    assert.deepEqual(e.manual, row.manual);
    return true;
  });
});

test('manual codex command only updates the sibling host binary when it exists, and uses x86_64 on intel', async () => {
  const p = '/usr/local/bin/codex';
  const { row } = await rowFor('codex', 'codex', p, p, {
    latest: '0.158.0', accessImpl: denied, arch: 'x64', existsImpl: () => false,
  });
  const cmd = row.manual.commands[0].command;
  assert.match(cmd, /for b in codex;/);
  assert.match(cmd, /x86_64-apple-darwin/);
});

test('agent without a manual template explains to use the installing tool', async () => {
  const p = '/usr/local/bin/opencode';
  const { row } = await rowFor('opencode', 'opencode', p, p, { accessImpl: denied });
  assert.deepEqual(row.manual.commands, []);
  assert.match(row.manual.reason, /tool that installed it/);
  assert.equal(row.canUpgrade, false);
});

test('not-writable npm global offers a sudo npm command for that prefix', async () => {
  const real = '/opt/homebrew/lib/node_modules/opencode-ai/bin/opencode.exe';
  const { row } = await rowFor('opencode', 'opencode', '/opt/homebrew/bin/opencode', real, { accessImpl: denied });
  assert.equal(row.canUpgrade, false);
  assert.equal(row.upgradeMode, 'manual');
  assert.ok(row.manual.commands[0].command.startsWith('sudo npm install -g --prefix /opt/homebrew opencode-ai@latest'));
});

test('not-writable homebrew offers the brew command without sudo', async () => {
  const real = '/opt/homebrew/Caskroom/codex/0.158.0/bin/codex';
  const { row } = await rowFor('codex', 'codex', '/opt/homebrew/bin/codex', real, { accessImpl: denied });
  assert.equal(row.manual.commands[0].command, 'brew upgrade --cask codex');
  assert.match(row.manual.reason, /not writable/);
});

// ---- jobs ----

function fakeSpawn() {
  const calls = [];
  const impl = (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 4242;
    child.killed = [];
    child.kill = (sig) => { child.killed.push(sig); };
    calls.push({ command, args, options, child });
    return child;
  };
  return { impl, calls };
}

async function jobFixture(agentId, cli, p, over = {}) {
  const versions = { current: '1.0.0' };
  const { status, opts } = await rowFor(agentId, cli, p, over.realpath || p, { ...over, versions });
  const spawn = fakeSpawn();
  const logs = [];
  const jobOpts = { ...opts, statusPayload: status, spawnImpl: spawn.impl, logImpl: (l) => logs.push(l), ...(over.jobExtra || {}) };
  return { versions, spawn, logs, jobOpts, opts };
}

async function settled(id) {
  return waitFor(() => {
    const j = svc.getUpgradeJob(id);
    return j && j.status !== 'running' ? j : null;
  }, { label: 'job settled' });
}

test('upgrade spawns with stdin ignored and a non-interactive environment', async () => {
  const p = '/Users/example-u/.opencode/bin/opencode';
  const fx = await jobFixture('opencode', 'opencode', p);
  fx.jobOpts.skipRefresh = true;
  const { job } = await svc.startUpgradeJob('opencode', fx.jobOpts);
  const call = fx.spawn.calls[0];
  assert.equal(call.options.stdio[0], 'ignore');
  assert.equal(call.options.env.CI, '1');
  assert.equal(call.options.env.NONINTERACTIVE, '1');
  assert.equal(call.options.env.HOMEBREW_NO_AUTO_UPDATE, '1');
  assert.equal(call.options.env.CODEX_NON_INTERACTIVE, '1');
  assert.equal(call.options.env.npm_config_yes, 'true');
  call.child.emit('close', 0, null);
  await settled(job.id);
});

const OPENCODE_PROMPT = '\u25c6  Install anyways?\n\u2502  \u25cb Yes\n\u2502  \u25cf No\n\u2514';

test('idle watchdog kills an updater that went quiet after a prompt and reports why', async () => {
  const p = '/Users/example-u/.opencode/bin/opencode';
  const fx = await jobFixture('opencode', 'opencode', p, { jobExtra: { idleTimeoutMs: 20 } });
  const { job } = await svc.startUpgradeJob('opencode', fx.jobOpts);
  fx.spawn.calls[0].child.stdout.emit('data', Buffer.from(OPENCODE_PROMPT));
  const done = await settled(job.id);
  assert.equal(done.status, 'failed');
  assert.equal(done.error, 'upgrade_stalled_waiting_for_input');
  assert.deepEqual(fx.spawn.calls[0].child.killed, ['SIGTERM']);
  assert.ok(done.output.some((o) => o.stream === 'stderr' && /waiting for an answer/.test(o.text)));
  assert.ok(fx.logs.some((l) => /end .*upgrade_stalled_waiting_for_input/.test(l)));
});

test('idle rule leaves a silent download and non-prompt output alone', async (t) => {
  const p = '/Users/example-u/.opencode/bin/opencode';
  const fx = await jobFixture('opencode', 'opencode', p, { jobExtra: { idleTimeoutMs: 10 } });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { job } = await svc.startUpgradeJob('opencode', fx.jobOpts);
  const child = fx.spawn.calls[0].child;
  child.stdout.emit('data', Buffer.from('changed 2 packages in 4s\n'));
  t.mock.timers.tick(60 * 1000); // far past the idle window, well under the overall timeout
  assert.equal(svc.getUpgradeJob(job.id).status, 'running');
  assert.deepEqual(child.killed, []);
  t.mock.timers.reset();
  child.emit('close', 0, null);
  await settled(job.id);
});

test('looksLikePrompt recognizes questions and ignores progress output', () => {
  const yes = ['Proceed? ', 'Continue [y/N]', 'ok (Y/n)', 'Password:', 'Press ENTER to continue', 'Press any key', '\u001b[1mOverwrite?\u001b[0m ', OPENCODE_PROMPT];
  for (const text of yes) assert.equal(svc.looksLikePrompt(text), true, text);
  const no = ['', 'changed 2 packages in 4s\n', 'added 1 package, and audited 2 packages in 3s', 'Downloading 45%', '==> Fetching dependencies for codex:'];
  for (const text of no) assert.equal(svc.looksLikePrompt(text), false, text);
});

test('exit 0 with the same version is a failure, not a success', async () => {
  const p = '/Users/example-u/.opencode/bin/opencode';
  const fx = await jobFixture('opencode', 'opencode', p, { latest: '2.0.0' });
  const { job } = await svc.startUpgradeJob('opencode', fx.jobOpts);
  fx.spawn.calls[0].child.emit('close', 0, null);
  const done = await settled(job.id);
  assert.equal(done.status, 'failed');
  assert.equal(done.phase, 'version_unchanged');
  assert.equal(done.error, 'upgrade_version_unchanged');
  assert.equal(done.beforeVersion, '1.0.0');
  assert.equal(done.afterVersion, '1.0.0');
  assert.ok(done.output.some((o) => /still 1\.0\.0/.test(o.text) && /different install/.test(o.text)));
});

test('exit 0 with the version moved succeeds and records before/after', async () => {
  const p = '/Users/example-u/.opencode/bin/opencode';
  const fx = await jobFixture('opencode', 'opencode', p, { latest: '2.0.0' });
  const { job } = await svc.startUpgradeJob('opencode', fx.jobOpts);
  fx.versions.current = '2.0.0';
  fx.spawn.calls[0].child.emit('close', 0, null);
  const done = await settled(job.id);
  assert.equal(done.status, 'succeeded');
  assert.equal(done.beforeVersion, '1.0.0');
  assert.equal(done.afterVersion, '2.0.0');
});

test('start and end are logged with job, agent, command, path, versions and outcome', async () => {
  const p = '/Users/example-u/.opencode/bin/opencode';
  const fx = await jobFixture('opencode', 'opencode', p, { latest: '2.0.0' });
  const { job } = await svc.startUpgradeJob('opencode', fx.jobOpts);
  fx.versions.current = '2.0.0';
  fx.spawn.calls[0].child.emit('close', 0, null);
  await settled(job.id);
  assert.equal(fx.logs.length, 2);
  assert.match(fx.logs[0], /^\[agent-upgrade\] start /);
  assert.ok(fx.logs[0].includes(`job=${job.id}`));
  assert.ok(fx.logs[0].includes('agent=opencode'));
  assert.ok(fx.logs[0].includes('cmd="opencode upgrade --method curl"'));
  assert.ok(fx.logs[0].includes(`path=${p}`));
  assert.match(fx.logs[1], /^\[agent-upgrade\] end /);
  assert.match(fx.logs[1], /status=succeeded/);
  assert.match(fx.logs[1], /code=0/);
  assert.match(fx.logs[1], /version=1\.0\.0 -> 2\.0\.0/);
  assert.match(fx.logs[1], /durationMs=\d+/);
  assert.ok(!fx.logs.join('\n').includes('PATH'), 'env values are never logged');
});

test('the cache schema version was bumped so stale rows are not reused', () => {
  // 6 removes the per-row qualification fields and the root qualification revision.
  assert.equal(svc.CACHE_VERSION, 6);
});

test('a schema-5 cache recomputes; a schema-6 row is reused for the ordinary TTL', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-version-cache-'));
  const cacheFile = path.join(dir, 'agent-versions.json');
  const TTL_MS = 6 * 60 * 60 * 1000;
  // Counts CLI-cache reads, not recomputes: since the agreement check a cache HIT also reads the CLI
  // cache once to prove the report still agrees with it, so a hit advances the counter by one and a
  // recompute by one. `cached`/`installedVersion` below are what say whether the row was served or
  // recomputed.
  let computes = 0;
  const opts = (now, extra = {}) => ({
    ...baseOpts({ agents: {} }),
    agentIds: ['codex'],
    cacheFile,
    now,
    ttlMs: TTL_MS,
    availabilityImpl: () => { computes++; return { ok: true, agents: {} }; },
    ...extra,
  });
  const cachedRow = (over = {}) => ({
    ok: true,
    version: svc.CACHE_VERSION,
    generatedAt: 1000,
    cached: false,
    updateCount: 0,
    agents: { codex: { id: 'codex', available: false, installedVersion: '0.999.0' } },
    ...over,
  });
  const readCache = () => JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  try {
    // A cold read computes and writes; the payload carries no approval state at all.
    const cold = await svc.getAgentVersionStatus(opts(1000));
    assert.equal(cold.cached, false);
    assert.equal(computes, 1);
    assert.equal('codexQualificationRevision' in cold, false);
    assert.equal('codexQualificationRevision' in readCache(), false);

    // A warm schema-6 row inside the TTL is served from cache, unchanged: no recompute (one
    // CLI-cache read validates it, the agreement check, and the stub reports nothing installed --
    // so the `available:false, path:null` row is in agreement and is still the served row).
    fs.writeFileSync(cacheFile, JSON.stringify(cachedRow()));
    const warm = await svc.getAgentVersionStatus(opts(2000));
    assert.equal(warm.cached, true);
    assert.equal(computes, 2, 'the hit validates against the CLI cache exactly once');
    assert.equal(warm.agents.codex.installedVersion, '0.999.0', 'the cached row is the served row');

    // Schema 5 is the previous build: its rows may still hold qualification fields, and they are
    // recomputed rather than served -- no revision stamp can rescue them.
    fs.writeFileSync(cacheFile, JSON.stringify(cachedRow({
      version: 5,
      codexQualificationRevision: '0.164.0',
      agents: { codex: { id: 'codex', available: true, installedVersion: '0.165.0', qualification: { state: 'unqualified' } } },
    })));
    const migrated = await svc.getAgentVersionStatus(opts(3000));
    assert.equal(migrated.cached, false);
    assert.equal(computes, 3);
    assert.equal(migrated.version, svc.CACHE_VERSION, 'the recompute rewrites the row at the current schema');
    assert.equal(readCache().version, svc.CACHE_VERSION);
    assert.equal('qualification' in readCache().agents.codex, false, 'the stale field does not survive the rewrite');

    // The six-hour TTL is otherwise unchanged: an expired row is recomputed (and, being expired, it is
    // never validated against the CLI cache first -- the TTL short-circuits before that read).
    fs.writeFileSync(cacheFile, JSON.stringify(cachedRow()));
    const expired = await svc.getAgentVersionStatus(opts(1000 + TTL_MS));
    assert.equal(expired.cached, false);
    assert.equal(computes, 4);

    // No caller-supplied stamp is consulted: the cache decision is schema + TTL + agents (+ the
    // agreement check) only.
    fs.writeFileSync(cacheFile, JSON.stringify(cachedRow({ generatedAt: 2000 })));
    const unusual = await svc.getAgentVersionStatus(opts(3000, { codexQualificationRevision: '0.1.0' }));
    assert.equal(unusual.cached, true);
    assert.equal(computes, 5, 'the hit validates against the CLI cache exactly once');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// `GET /api/models/agent-versions` served a just-installed Claude Code as
// `available:false, path:null, status:"missing"` for up to the six-hour TTL, while in the same minute
// `available-agents` and `agent-cli-cache.json` both had it. The versions cache is only trustworthy
// while it agrees with the CLI cache (the authority `checkAgentVersions` derives every row from); a
// disagreement must recompute rather than serve the stale row.
test('a cached report that says a just-installed CLI is missing is recomputed against the CLI cache', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-version-cache-'));
  const cacheFile = path.join(dir, 'agent-versions.json');
  const cliPath = '/usr/local/bin/claude';
  // The report on disk was written before the CLI existed: claude-code reads as missing.
  fs.writeFileSync(cacheFile, JSON.stringify({
    ok: true,
    version: svc.CACHE_VERSION,
    generatedAt: 1000,
    cached: false,
    updateCount: 0,
    agents: {
      'claude-code': { id: 'claude-code', cli: 'claude', available: false, path: null, installedVersion: '', status: 'missing' },
    },
  }));
  const opts = {
    ...baseOpts({ agents: { claude: entry(cliPath) }, versions: { current: '1.0.0' }, latest: '1.0.0' }),
    agentIds: ['claude-code'],
    cacheFile,
    now: 2000,
    ttlMs: 6 * 60 * 60 * 1000,
  };
  try {
    const status = await svc.getAgentVersionStatus(opts);
    assert.equal(status.cached, false, 'a report that disagrees with the CLI cache is recomputed');
    assert.equal(status.agents['claude-code'].available, true, 'a CLI the cache reports available is never served as missing');
    assert.equal(status.agents['claude-code'].path, cliPath);
    assert.notEqual(status.agents['claude-code'].status, 'missing');

    // The recompute is written back, so the next read inside the TTL is a hit again -- and the hit
    // still agrees, because the row it now carries is the CLI cache's own verdict.
    const next = await svc.getAgentVersionStatus({ ...opts, now: 3000 });
    assert.equal(next.cached, true);
    assert.equal(next.agents['claude-code'].available, true);

    // The other direction is the same rule: a report claiming the CLI is installed is stale once the
    // CLI cache no longer has it, and it too must be recomputed rather than served.
    fs.writeFileSync(cacheFile, JSON.stringify({
      ok: true, version: svc.CACHE_VERSION, generatedAt: 1000, cached: false, updateCount: 0,
      agents: { 'claude-code': { id: 'claude-code', cli: 'claude', available: true, path: cliPath, installedVersion: '9.9.9', status: 'current' } },
    }));
    const removed = await svc.getAgentVersionStatus({
      ...opts,
      now: 5000,
      availabilityImpl: () => ({ ok: true, agents: {} }),
    });
    assert.equal(removed.cached, false, 'a CLI the cache no longer reports is recomputed');
    assert.equal(removed.agents['claude-code'].available, false);
    assert.equal(removed.agents['claude-code'].status, 'missing');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a cached report that agrees with the CLI cache is still served from cache', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-version-cache-'));
  const cacheFile = path.join(dir, 'agent-versions.json');
  const cliPath = '/usr/local/bin/claude';
  fs.writeFileSync(cacheFile, JSON.stringify({
    ok: true,
    version: svc.CACHE_VERSION,
    generatedAt: 1000,
    cached: false,
    updateCount: 0,
    agents: {
      'claude-code': { id: 'claude-code', cli: 'claude', available: true, path: cliPath, installedVersion: '9.9.9', status: 'current' },
    },
  }));
  // The CLI cache agrees: `claude` is installed at exactly the cached path.
  const opts = {
    ...baseOpts({ agents: { claude: entry(cliPath) }, versions: { current: '1.0.0' }, latest: '1.0.0' }),
    agentIds: ['claude-code'],
    cacheFile,
    now: 2000,
    ttlMs: 6 * 60 * 60 * 1000,
  };
  try {
    const status = await svc.getAgentVersionStatus(opts);
    assert.equal(status.cached, true, 'agreement keeps the TTL cache alive');
    assert.equal(status.agents['claude-code'].installedVersion, '9.9.9', 'the cached row is served, not recomputed');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a malicious latestVersion never becomes a shell command', async () => {
  const p = '/usr/local/bin/codex';
  const { row } = await rowFor('codex', 'codex', p, p, { latest: '1.2.3"; rm -rf ~ #', accessImpl: denied });
  assert.deepEqual(row.manual.commands, []);
  assert.match(row.manual.reason, /tool that installed it/);
});

test('paths in manual commands are shell-quoted', async () => {
  const prefix = "/opt/my prefix/it's";
  const real = `${prefix}/lib/node_modules/opencode-ai/bin/opencode.exe`;
  const { row } = await rowFor('opencode', 'opencode', `${prefix}/bin/opencode`, real, { accessImpl: denied });
  assert.equal(row.manual.commands[0].command, `sudo npm install -g --prefix '/opt/my prefix/it'\\''s' opencode-ai@latest`);
  const codexPath = "/opt/we ird/codex";
  const { row: codex } = await rowFor('codex', 'codex', codexPath, codexPath, { latest: '0.158.0', accessImpl: denied });
  assert.match(codex.manual.commands[0].command, /dest='\/opt\/we ird'; for b in/);
  assert.match(codex.manual.commands[0].command, /"\$dest\/\$b"/);
});

// ---- truthful status ----

test('a homebrew-cask Codex row takes latest from the cask API', async () => {
  const real = '/opt/homebrew/Caskroom/codex/0.158.0/bin/codex';
  const urls = [];
  const { row } = await rowFor('codex', 'codex', '/opt/homebrew/bin/codex', real, {
    extra: { fetchJsonImpl: async (url) => { urls.push(url); return { version: '0.160.0' }; } },
  });
  assert.deepEqual(urls, ['https://formulae.brew.sh/api/cask/codex.json']);
  assert.equal(row.latestVersion, '0.160.0');
  assert.equal(row.latestChannel, 'homebrew-cask');
});

test('a homebrew formula row takes versions.stable from the formula API', async () => {
  const real = '/opt/homebrew/Cellar/gemini-cli/0.5.0/bin/gemini';
  const urls = [];
  const { row } = await rowFor('gemini-cli', 'gemini', '/opt/homebrew/bin/gemini', real, {
    extra: { fetchJsonImpl: async (url) => { urls.push(url); return { versions: { stable: '0.6.0' } }; } },
  });
  assert.deepEqual(urls, ['https://formulae.brew.sh/api/formula/gemini-cli.json']);
  assert.equal(row.latestVersion, '0.6.0');
  assert.equal(row.latestChannel, 'homebrew');
});

test('an unsafe cask token is never put in a URL', async () => {
  const real = '/opt/homebrew/Caskroom/co dex/0.158.0/bin/codex';
  let called = false;
  const { row } = await rowFor('codex', 'codex', '/opt/homebrew/bin/codex', real, {
    extra: { fetchJsonImpl: async () => { called = true; return { version: '9.9.9' }; } },
  });
  assert.equal(called, false);
  assert.equal(row.status, 'latest_unknown');
  assert.equal(row.latestChannel, '');
});

test('a codex install at an unwritable system path still gets an npm latest', async () => {
  const p = '/usr/local/bin/codex';
  const urls = [];
  const { row } = await rowFor('codex', 'codex', p, p, {
    accessImpl: denied,
    extra: { fetchJsonImpl: async (url) => { urls.push(url); return { version: '2.0.0' }; } },
  });
  assert.match(urls[0], /registry\.npmjs\.org\/%40openai%2Fcodex\/latest$/);
  assert.equal(row.latestChannel, 'self-update');
  assert.equal(row.latestVersion, '2.0.0');
});

test('cursor latest comes from the install script; no match is latest_unknown, never thrown', async () => {
  const p = '/Users/example-u/.local/share/cursor-agent/versions/2026.09.01-aaaaaaa/cursor-agent';
  const script = 'curl https://downloads.cursor.com/lab/2026.10.01-e373342/darwin/arm64/agent-cli-package.tar.gz';
  const { row } = await rowFor('cursor', 'cursor-agent', p, p, {
    versions: { current: '2026.09.01-aaaaaaa' },
    extra: { fetchTextImpl: async () => script },
  });
  assert.equal(row.latestVersion, '2026.10.01-e373342');
  assert.equal(row.latestChannel, 'self-update');
  const miss = await rowFor('cursor', 'cursor-agent', p, p, { extra: { fetchTextImpl: async () => 'no build here' } });
  assert.equal(miss.row.status, 'latest_unknown');
  assert.equal(miss.row.latestVersion, '');
  assert.ok(miss.row.latestError);
  const boom = await rowFor('cursor', 'cursor-agent', p, p, { extra: { fetchTextImpl: async () => { throw new Error('registry_timeout'); } } });
  assert.equal(boom.row.status, 'latest_unknown');
  assert.equal(boom.row.latestError, 'registry_timeout');
});

test('every channel classifyInstall can return has a latest source or is latest_unknown by design', () => {
  const { classifyInstall } = require('../lib/agent-upgrade-planner');
  const paths = [
    '/opt/homebrew/Caskroom/x/1.0.0/bin/x',
    '/opt/homebrew/Cellar/x/1.0.0/bin/x',
    '/x/lib/node_modules/PKG/bin/x',
    '/usr/local/bin/x',
  ];
  // Channels with no source by design: unknown never occurs for these defs, cursor has no brew/npm API.
  // dsh (DeepSeek Harness) has no brew channel either: homebrew/core's `dsh` formula is the
  // unrelated "Dancer's shell" and there is no homebrew-cask for it, so neither is a latest source
  // (only the npm package @deepseek-ai/dsh is — see the definition's installIdentity).
  const noSourceByDesign = {
    cursor: ['homebrew-cask', 'homebrew', 'npm-global'],
    'gemini-cli': ['self-update'],
    dsh: ['homebrew-cask', 'homebrew'],
  };
  for (const def of Object.values(svc.AGENT_DEFINITIONS)) {
    const seen = new Set();
    for (const tpl of paths) {
      const pkg = def.latest && def.latest['npm-global'] ? def.latest['npm-global'].package : 'none';
      const p = tpl.replace('PKG', pkg).replace(/\/x(?=\/)/, `/${def.id}`);
      const info = classifyInstall({ available: true, path: p, realpath: p }, def);
      seen.add(info.source);
    }
    for (const source of seen) {
      const by = (noSourceByDesign[def.id] || []).includes(source);
      assert.ok(source === 'unknown' || by || (def.latest && def.latest[source]), `${def.id} channel ${source} has no latest source`);
    }
  }
});

test('brew jobs refresh brew metadata; npm jobs keep the no-auto-update env', async () => {
  const { _upgradeEnv } = require('../lib/agent-upgrade-jobs');
  const base = { HOMEBREW_NO_AUTO_UPDATE: '1', PATH: '/usr/bin' };
  assert.equal('HOMEBREW_NO_AUTO_UPDATE' in _upgradeEnv(base, 'homebrew-cask'), false);
  assert.equal('HOMEBREW_NO_AUTO_UPDATE' in _upgradeEnv(base, 'homebrew'), false);
  assert.equal(_upgradeEnv({ PATH: '/usr/bin' }, 'npm-global').HOMEBREW_NO_AUTO_UPDATE, '1');
  assert.equal(_upgradeEnv({}, 'self-update').CODEX_NON_INTERACTIVE, '1');
  const fx = await jobFixture('codex', 'codex', '/opt/homebrew/bin/codex', { realpath: '/opt/homebrew/Caskroom/codex/0.158.0/bin/codex', existsImpl: (q) => q === '/opt/homebrew/bin/brew' });
  fx.jobOpts.skipRefresh = true;
  fx.jobOpts.env = base;
  const { job } = await svc.startUpgradeJob('codex', fx.jobOpts);
  assert.equal(fx.spawn.calls[0].command, '/opt/homebrew/bin/brew');
  assert.equal('HOMEBREW_NO_AUTO_UPDATE' in fx.spawn.calls[0].options.env, false);
  fx.spawn.calls[0].child.emit('close', 0, null);
  await settled(job.id);
});

test('exit 0, same version, no known update is already_current', async () => {
  const p = '/Users/example-u/.opencode/bin/opencode';
  const fx = await jobFixture('opencode', 'opencode', p, { latest: '1.0.0' });
  const { job } = await svc.startUpgradeJob('opencode', fx.jobOpts);
  fx.spawn.calls[0].child.emit('close', 0, null);
  const done = await settled(job.id);
  assert.equal(done.status, 'succeeded');
  assert.equal(done.outcome, 'already_current');
  assert.equal(done.phase, 'already_current');
  assert.ok(done.output.some((o) => /Already up to date\./.test(o.text)));
  assert.ok(!done.output.some((o) => /Upgrade complete\./.test(o.text)));
  assert.match(fx.logs[1], /outcome=already_current/);
});

test('job outcomes: updated, version_unchanged', async () => {
  const p = '/Users/example-u/.opencode/bin/opencode';
  const a = await jobFixture('opencode', 'opencode', p, { latest: '2.0.0' });
  const { job: ja } = await svc.startUpgradeJob('opencode', a.jobOpts);
  a.versions.current = '2.0.0';
  a.spawn.calls[0].child.emit('close', 0, null);
  assert.equal((await settled(ja.id)).outcome, 'updated');
  const b = await jobFixture('opencode', 'opencode', p, { latest: '2.0.0' });
  const { job: jb } = await svc.startUpgradeJob('opencode', b.jobOpts);
  b.spawn.calls[0].child.emit('close', 0, null);
  const done = await settled(jb.id);
  assert.equal(done.outcome, 'version_unchanged');
  assert.equal(done.error, 'upgrade_version_unchanged');
});

test('a skipped refresh leaves outcome empty', async () => {
  const p = '/Users/example-u/.opencode/bin/opencode';
  const fx = await jobFixture('opencode', 'opencode', p);
  fx.jobOpts.skipRefresh = true;
  const { job } = await svc.startUpgradeJob('opencode', fx.jobOpts);
  fx.spawn.calls[0].child.emit('close', 0, null);
  const done = await settled(job.id);
  assert.equal(done.status, 'succeeded');
  assert.equal(done.outcome, '');
});

test('startUpgradeJob forces a status refresh before planning', async () => {
  const calls = [];
  const order = [];
  const row = { available: true, installedVersion: '1.0.0', latestVersion: '1.0.0', status: 'current', hasUpdate: false, upgradeMode: 'self-update', upgradeCommand: 'x update', upgradeExec: { command: '/bin/x', args: ['update'] }, installSource: 'self-update', path: '/bin/x' };
  const { startUpgradeJob } = require('../lib/agent-upgrade-jobs').createJobRunner({
    getAgentVersionStatus: async (o) => { calls.push(o); order.push('status'); return { agents: { opencode: row } }; },
    buildUpgradePlan: (id, st) => { order.push('plan'); return svc.buildUpgradePlan(id, st); },
  });
  const spawn = fakeSpawn();
  const { job } = await startUpgradeJob('opencode', { spawnImpl: spawn.impl, logImpl: () => {}, skipRefresh: true });
  assert.equal(calls[0].force, true);
  assert.deepEqual(order, ['status', 'plan']);
  spawn.calls[0].child.emit('close', 0, null);
  await settled(job.id);
});

test('a forced check asks the availability impl to rescan; a plain check does not', async () => {
  const seen = [];
  const mk = () => ({ ...baseOpts({ agents: {} }), availabilityImpl: (o) => { seen.push(o.rescan); return { ok: true, agents: {} }; }, agentIds: ['codex'] });
  await svc.checkAgentVersions(mk());
  await svc.getAgentVersionStatus({ ...mk(), force: true });
  assert.deepEqual(seen, [false, true]);
});

test('the row lists installs that were not chosen as otherInstalls', async () => {
  const chosen = { ...entry('/b/codex', '/b/codex'), candidates: [
    { path: '/a/codex', realpath: '/a/codex', preferred: false },
    { path: '/b/codex', realpath: '/b/codex', preferred: true },
  ] };
  const opts = baseOpts({ agents: { codex: chosen } });
  opts.agentIds = ['codex'];
  const status = await svc.checkAgentVersions(opts);
  assert.deepEqual(status.agents.codex.otherInstalls, [{ path: '/a/codex', realpath: '/a/codex' }]);
  const none = await rowFor('codex', 'codex', '/c/codex', '/c/codex');
  assert.deepEqual(none.row.otherInstalls, []);
});

// ── scheduled check, opt-in automatic upgrade, hook refresh ──
function row(over) {
  return { hasUpdate: true, canUpgrade: true, upgradeMode: 'self-update', installedVersion: '1.0.0', latestVersion: '2.0.0', ...over };
}

function make(over = {}) {
  const state = { rows: over.rows || { codex: row() }, attempts: {}, started: [], logs: [], reports: [], statusCalls: 0, live: over.live || new Set(), enabled: over.enabled !== false, deferrals: [] };
  const updater = au.createAutoUpdater({
    getStatus: async () => { state.statusCalls++; return { agents: state.rows }; },
    startJob: over.startJob || (async (a) => { state.started.push(a); return { job: {} }; }),
    hasRunningJob: over.hasRunningJob || (() => false),
    liveSessionAgents: () => state.live,
    // The optional pair the tick uses to record a deferral. Defaults mirror the
    // library's: a no-op write and a zero live count.
    writeDeferral: over.writeDeferral || (async (agent, d) => { state.deferrals.push([agent, d]); }),
    liveSessionCount: over.liveSessionCount || (() => 0),
    isEnabled: () => state.enabled,
    readAttempts: () => state.attempts,
    writeAttempts: (a) => { state.attempts = a; },
    report: (l, e) => state.reports.push([l, e]),
    log: (l) => state.logs.push(l),
    setTimeoutImpl: over.setTimeoutImpl,
    clearTimeoutImpl: over.clearTimeoutImpl,
  });
  return { state, updater };
}

test('starts once per latest version and records the attempt', async () => {
  const { state, updater } = make();
  assert.deepEqual(await updater.tick(), [{ agent: 'codex', action: 'started' }]);
  assert.equal(state.attempts.codex.version, '2.0.0');
  assert.equal(state.attempts.codex.outcome, 'started');
  assert.deepEqual(await updater.tick(), [{ agent: 'codex', action: 'already_attempted' }]);
  state.rows.codex = row({ latestVersion: '2.1.0' });
  assert.deepEqual(await updater.tick(), [{ agent: 'codex', action: 'started' }]);
  assert.deepEqual(state.started, ['codex', 'codex']);
  assert.match(state.logs[0], /^\[agent-auto-update\] agent=codex action=started installed=1\.0\.0 latest=2\.0\.0$/);
});

test('no_update and manual_only rows never start a job', async () => {
  const { state, updater } = make({ rows: { a: row({ hasUpdate: false }), b: row({ canUpgrade: false }) } });
  assert.deepEqual(await updater.tick(), [{ agent: 'a', action: 'no_update' }, { agent: 'b', action: 'manual_only' }]);
  assert.deepEqual(state.started, []);
});

test('live sessions defer npm-global/homebrew but not self-update', async () => {
  const { state, updater } = make({ rows: { codex: row({ upgradeMode: 'npm-global' }), opencode: row({ upgradeMode: 'self-update' }), x: row({ upgradeMode: 'homebrew-cask' }) }, live: new Set(['codex', 'opencode', 'x']) });
  const out = await updater.tick();
  assert.deepEqual(out, [{ agent: 'codex', action: 'deferred_live_sessions' }, { agent: 'opencode', action: 'started' }, { agent: 'x', action: 'deferred_live_sessions' }]);
  assert.equal(state.attempts.codex, undefined);
  assert.deepEqual(state.started, ['opencode']);
  state.live = new Set();
  assert.equal((await updater.tick()).find((r) => r.agent === 'codex').action, 'started');
});

test('setting off disables every updatable row but still refreshes status', async () => {
  const { state, updater } = make({ enabled: false });
  assert.deepEqual(await updater.tick(), [{ agent: 'codex', action: 'disabled' }]);
  assert.equal(state.statusCalls, 1);
  assert.deepEqual(state.started, []);
});

test('a running job is reported and not duplicated', async () => {
  const { state, updater } = make({ hasRunningJob: () => true });
  assert.deepEqual(await updater.tick(), [{ agent: 'codex', action: 'job_running' }]);
  assert.deepEqual(state.started, []);
});

test('50 failing ticks start one job per latest version; overlap and stop behave', async () => {
  const { state, updater } = make({ startJob: async (a) => { throw new Error('boom ' + a); } });
  for (let i = 0; i < 50; i++) await updater.tick();
  assert.equal(Object.keys(state.attempts).length, 1);
  assert.equal(state.reports.length, 1, 'only the first tick tried and failed');
  assert.equal(state.reports[0][0], 'agent-auto-update:tick');

  let release;
  const gate = new Promise((r) => { release = r; });
  const slow = make({ startJob: async (a) => { slow.state.started.push(a); await gate; } });
  const first = slow.updater.tick();
  assert.deepEqual(await slow.updater.tick(), []);
  release();
  await first;
  assert.deepEqual(slow.state.started, ['codex']);

  const timers = []; const cleared = [];
  const t = make({ setTimeoutImpl: (fn, ms) => { const h = { fn, ms, unref() {} }; timers.push(h); return h; }, clearTimeoutImpl: (h) => cleared.push(h) });
  t.updater.start();
  assert.equal(timers[0].ms, au.FIRST_TICK_MS);
  await timers[0].fn();
  assert.equal(timers[1].ms, au.TICK_MS);
  t.updater.stop();
  assert.deepEqual(cleared, [timers[1]]);
  await timers[1].fn.call();
  assert.equal(timers.length, 2, 'a stopped updater does not re-arm');
});

// ── a deferral is recorded durably and shown on the AI Providers card ──
test('a deferred_live_sessions tick records the latest version with its live-session count', async () => {
  const asked = [];
  const { state, updater } = make({
    rows: { codex: row({ upgradeMode: 'npm-global' }) },
    live: new Set(['codex']),
    liveSessionCount: (agent) => { asked.push(agent); return agent === 'codex' ? 9 : 0; },
  });
  assert.deepEqual(await updater.tick(), [{ agent: 'codex', action: 'deferred_live_sessions' }]);
  assert.deepEqual(state.deferrals, [['codex', { version: '2.0.0', liveCount: 9 }]]);
  assert.deepEqual(asked, ['codex'], 'the count is asked of the agent being deferred');
  assert.deepEqual(state.started, []);
});

test('a started tick clears any prior deferral', async () => {
  const { state, updater } = make({ rows: { codex: row({ upgradeMode: 'npm-global' }) } });
  assert.deepEqual(await updater.tick(), [{ agent: 'codex', action: 'started' }]);
  assert.deepEqual(state.deferrals, [['codex', null]]);
});

test('a no_update tick clears any prior deferral and an already_attempted tick keeps it cleared', async () => {
  const { state, updater } = make({ rows: { codex: row({ hasUpdate: false }) } });
  assert.deepEqual(await updater.tick(), [{ agent: 'codex', action: 'no_update' }]);
  assert.deepEqual(state.deferrals, [['codex', null]]);
  const again = make();
  assert.deepEqual(await again.updater.tick(), [{ agent: 'codex', action: 'started' }]);
  assert.deepEqual(await again.updater.tick(), [{ agent: 'codex', action: 'already_attempted' }]);
  assert.deepEqual(again.state.deferrals, [['codex', null], ['codex', null]]);
});

test('a disabled tick never touches the deferral', async () => {
  const { state, updater } = make({ enabled: false });
  assert.deepEqual(await updater.tick(), [{ agent: 'codex', action: 'disabled' }]);
  assert.deepEqual(state.deferrals, [], 'disabled leaves a prior deferral alone');
  // The other two actions that are neither a deferral nor a resolution also leave it alone.
  const jobRunning = make({ hasRunningJob: () => true });
  assert.deepEqual(await jobRunning.updater.tick(), [{ agent: 'codex', action: 'job_running' }]);
  assert.deepEqual(jobRunning.state.deferrals, []);
  const manual = make({ rows: { codex: row({ canUpgrade: false }) } });
  assert.deepEqual(await manual.updater.tick(), [{ agent: 'codex', action: 'manual_only' }]);
  assert.deepEqual(manual.state.deferrals, []);
});

// ── the user's preference admits the upgrade; no per-version approval is consulted ──
test('an unseen future latest starts when enabled and eligible, with no approval metadata', async () => {
  // 0.999.0 exists in no CTM release's code and in no historical row. The updater is handed a
  // status row with no qualification fields at all (the shape lib/agent-version-service.js now
  // produces) and must still start the job.
  const unseen = row({ latestVersion: '0.999.0' });
  assert.equal('qualification' in unseen, false);
  const { state, updater } = make({ rows: { codex: unseen } });
  assert.deepEqual(await updater.tick(), [{ agent: 'codex', action: 'started' }]);
  assert.deepEqual(state.started, ['codex']);
  assert.equal(state.attempts.codex.version, '0.999.0');
  assert.equal(state.attempts.codex.outcome, 'started');
  assert.equal(state.reports.length, 0);
  assert.match(state.logs[0], /^\[agent-auto-update\] agent=codex action=started installed=1\.0\.0 latest=0\.999\.0$/);
  // One attempt per latest version is the only dedup: the second tick is the attempt, not a policy.
  assert.deepEqual(await updater.tick(), [{ agent: 'codex', action: 'already_attempted' }]);
  assert.deepEqual(state.started, ['codex']);
});

test('the ordinary gates still hold for an unseen future version', async () => {
  const future = { latestVersion: '0.999.0' };

  // The user's setting is off: no job, but status is still refreshed.
  const off = make({ rows: { codex: row(future) }, enabled: false });
  assert.deepEqual(await off.updater.tick(), [{ agent: 'codex', action: 'disabled' }]);
  assert.equal(off.state.statusCalls, 1);
  assert.deepEqual(off.state.started, []);

  // A live session on an install the upgrade replaces still defers, and writes no attempt.
  const live = make({ rows: { codex: row({ ...future, upgradeMode: 'npm-global' }) }, live: new Set(['codex']) });
  assert.deepEqual(await live.updater.tick(), [{ agent: 'codex', action: 'deferred_live_sessions' }]);
  assert.deepEqual(live.state.attempts, {});
  live.state.live = new Set();
  assert.deepEqual(await live.updater.tick(), [{ agent: 'codex', action: 'started' }]);

  // A running job is never duplicated.
  const busy = make({ rows: { codex: row(future) }, hasRunningJob: () => true });
  assert.deepEqual(await busy.updater.tick(), [{ agent: 'codex', action: 'job_running' }]);
  assert.deepEqual(busy.state.started, []);

  // A jobless row (no update, or no executable upgrade) is untouched.
  const nothing = make({ rows: { a: row({ ...future, hasUpdate: false }), b: row({ ...future, canUpgrade: false }) } });
  assert.deepEqual(await nothing.updater.tick(), [{ agent: 'a', action: 'no_update' }, { agent: 'b', action: 'manual_only' }]);
  assert.deepEqual(nothing.state.started, []);
});

test('a newer attempt supersedes the previous one, and neither the row nor the runtime carries approval state', async () => {
  const { state, updater } = make({ rows: { codex: row({ latestVersion: '0.999.0' }) } });
  assert.deepEqual(await updater.tick(), [{ agent: 'codex', action: 'started' }]);
  state.rows.codex = row({ latestVersion: '1.0.0' });
  assert.deepEqual(await updater.tick(), [{ agent: 'codex', action: 'started' }]);
  assert.deepEqual(state.started, ['codex', 'codex']);
  assert.equal(state.attempts.codex.version, '1.0.0');
});

test('a version row carries no per-version approval state, whatever the registry offers', async () => {
  // 0.999.0 is a version no CTM release ever measured: the row is produced normally, with no
  // qualification object, and the update stays offered.
  const future = await rowFor('codex', 'codex', '/b/codex', '/b/codex', { latest: '0.999.0', versions: { current: '0.164.0' } });
  assert.equal('qualification' in future.row, false);
  assert.equal('installedQualification' in future.row, false);
  assert.equal(future.row.latestVersion, '0.999.0');
  assert.equal(future.row.hasUpdate, true);

  const current = await rowFor('codex', 'codex', '/b/codex', '/b/codex', { latest: '0.164.0', versions: { current: '0.164.0' } });
  assert.equal('qualification' in current.row, false);
  assert.equal(current.row.status, 'current');

  const ahead = await rowFor('codex', 'codex', '/b/codex', '/b/codex', { latest: '0.164.0', versions: { current: '0.999.0' } });
  assert.equal('qualification' in ahead.row, false);
  assert.equal(ahead.row.status, 'ahead');

  const unknownLatest = await rowFor('codex', 'codex', '/b/codex', '/b/codex', { extra: { fetchJsonImpl: async () => ({}) } });
  assert.equal('qualification' in unknownLatest.row, false);
  assert.equal(unknownLatest.row.status, 'latest_unknown');

  const other = await rowFor('opencode', 'opencode', '/b/opencode', '/b/opencode');
  assert.equal('qualification' in other.row, false);
  assert.equal('installedQualification' in other.row, false);
});

test('liveAgentIds maps session commands and types to agent ids', () => {
  const map = new Map([
    ['1', { cmd: '/usr/local/bin/claude --resume x', type: 'claude' }],
    ['2', { cmd: 'cursor-agent', type: 'cursor' }],
    ['3', { cmd: 'bash', type: 'shell' }],
    ['4', { cmd: 'codex', type: 'codex', status: 'exited' }],
  ]);
  assert.deepEqual([...au.liveAgentIds(map, (s) => s.status !== 'exited')].sort(), ['claude-code', 'cursor']);
});

test('state file: defaults off, legacy shapes read as off, 0600, outcome writes only for auto jobs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-auto-update-'));
  try {
    const fp = path.join(dir, 'agent-auto-update.json');
    const file = au.createStateFile(fp);
    assert.deepEqual(await file.read(), { enabled: false, attempts: {}, deferrals: {} });
    fs.writeFileSync(fp, JSON.stringify({ codex: { version: '2' } }));
    assert.deepEqual(await file.read(), { enabled: false, attempts: {}, deferrals: {} }, 'legacy file without the keys');
    fs.writeFileSync(fp, JSON.stringify({ enabled: 'true', attempts: [] }));
    assert.deepEqual(await file.read(), { enabled: false, attempts: {}, deferrals: {} }, 'enabled only when exactly true');
    fs.writeFileSync(fp, JSON.stringify({ enabled: true, attempts: [], deferrals: [] }));
    assert.deepEqual(await file.read(), { enabled: true, attempts: {}, deferrals: {} }, 'a non-object attempts/deferrals reads as empty');
    await file.write({ enabled: true, attempts: { codex: { version: '2', at: 1, outcome: 'started' } } });
    assert.equal(fs.statSync(fp).mode & 0o777, 0o600);
    await au.recordJobOutcome(file, { trigger: 'user', agent: 'codex', outcome: 'updated' });
    assert.equal((await file.read()).attempts.codex.outcome, 'started');
    await au.recordJobOutcome(file, { trigger: 'auto', agent: 'codex', outcome: 'updated' });
    const state = await file.read();
    assert.equal(state.attempts.codex.outcome, 'updated');
    assert.equal(state.enabled, true, 'an outcome write preserves the preference');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('state file: a concurrent outcome write and enable write both survive', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-auto-update-'));
  try {
    const file = au.createStateFile(path.join(dir, 'agent-auto-update.json'));
    await file.write({ enabled: false, attempts: { codex: { version: '2', at: 1, outcome: 'started' } } });
    await Promise.all([
      au.recordJobOutcome(file, { trigger: 'auto', agent: 'codex', outcome: 'updated' }),
      file.update((st) => ({ ...st, enabled: true })),
      file.update((st) => ({ ...st, attempts: { ...st.attempts, opencode: { version: '3', at: 2, outcome: 'started' } } })),
    ]);
    const state = await file.read();
    assert.equal(state.enabled, true);
    assert.equal(state.attempts.codex.outcome, 'updated');
    assert.equal(state.attempts.opencode.version, '3');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// The durable half. `now` is injected so `since` is asserted, not read off a clock.
test('a deferral holds its since while the version is unchanged, restarts on a newer version, and null removes it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-auto-update-'));
  try {
    let clock = 1000;
    const file = au.createStateFile(path.join(dir, 'agent-auto-update.json'), { now: () => clock });
    clock = 1111;
    await file.writeDeferral('codex', { version: '0.169.0', liveCount: 3 });
    assert.deepEqual((await file.read()).deferrals.codex, { version: '0.169.0', since: 1111, liveCount: 3 });
    clock = 2222;
    await file.writeDeferral('codex', { version: '0.169.0', liveCount: 9 });
    assert.deepEqual((await file.read()).deferrals.codex, { version: '0.169.0', since: 1111, liveCount: 9 }, 'same version: the wait started at 1111, the load was refreshed');
    clock = 3333;
    await file.writeDeferral('codex', { version: '0.170.0', liveCount: 1 });
    assert.deepEqual((await file.read()).deferrals.codex, { version: '0.170.0', since: 3333, liveCount: 1 }, 'a newer version restarts the wait');
    await file.writeDeferral('codex', null);
    assert.deepEqual((await file.read()).deferrals, {}, 'null deletes the entry');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('enabled, attempts and deferrals all survive a deferral write and a toggle write', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-auto-update-'));
  try {
    const file = au.createStateFile(path.join(dir, 'agent-auto-update.json'), { now: () => 7 });
    await file.write({ enabled: true, attempts: { codex: { version: '2', at: 1, outcome: 'started' } } });
    await file.writeDeferral('codex', { version: '2.1.0', liveCount: 2 });
    await file.writeDeferral('opencode', { version: '3.0.0', liveCount: 4 });
    await file.update((st) => ({ ...st, enabled: false })); // the toggle write
    const state = await file.read();
    assert.equal(state.enabled, false, 'the toggle survives the deferral writes');
    assert.equal(state.attempts.codex.outcome, 'started', 'attempts survive the deferral writes');
    assert.deepEqual(state.deferrals, {
      codex: { version: '2.1.0', since: 7, liveCount: 2 },
      opencode: { version: '3.0.0', since: 7, liveCount: 4 },
    });
    await file.writeDeferral('codex', null);
    const after = await file.read();
    assert.equal(after.enabled, false);
    assert.equal(after.attempts.codex.outcome, 'started', 'clearing one deferral keeps the rest of the state');
    assert.deepEqual(Object.keys(after.deferrals), ['opencode']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('job runner: trigger on snapshot and logs, onJobEnd once per job, throwing callback never fails the job', async () => {
  const logs = []; const ended = [];
  const status = { agents: { codex: { installedVersion: '1.0.0', latestVersion: '2.0.0', hasUpdate: true } } };
  const runner = createJobRunner({
    getAgentVersionStatus: async () => status,
    buildUpgradePlan: () => ({ agent: 'codex', name: 'Codex', command: 'x', args: [], commandLabel: 'x', currentVersion: '1.0.0' }),
    onJobEnd: (job) => { ended.push(job); throw new Error('callback broke'); },
  });
  const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => {};
  const { job } = await runner.startUpgradeJob('codex', { trigger: 'auto', spawnImpl: () => child, logImpl: (l) => logs.push(l), skipRefresh: true });
  assert.equal(job.trigger, 'auto');
  child.emit('close', 1, null);
  await new Promise((r) => setImmediate(r));
  assert.equal(ended.length, 1);
  assert.equal(ended[0].trigger, 'auto');
  assert.equal(ended[0].status, 'failed');
  assert.ok(logs.every((l) => /trigger=auto/.test(l) || /on-end-failed/.test(l)));
  assert.ok(logs.some((l) => /on-end-failed/.test(l)));
  require('../lib/agent-upgrade-jobs')._upgradeJobs.clear();
});

test('refreshOutdatedHooks rewrites only outdated, only on primary', () => {
  const calls = [];
  const states = { a: { state: 'outdated' }, b: { state: 'missing' }, c: { state: 'installed' }, d: { state: 'outdated', error: 'x' }, e: { state: 'terminal' } };
  const args = { agents: Object.keys(states), port: 3456, hookStatus: (a) => states[a], install: (a, p) => calls.push([a, p]), log: () => {} };
  assert.deepEqual(refreshOutdatedHooks({ ...args, isPrimary: false }), []);
  assert.deepEqual(calls, []);
  assert.deepEqual(refreshOutdatedHooks({ ...args, isPrimary: true }), ['a']);
  assert.deepEqual(calls, [['a', 3456]]);
  const reports = [];
  refreshOutdatedHooks({ ...args, agents: ['a'], install: () => { throw new Error('nope'); }, report: (l) => reports.push(l) });
  assert.deepEqual(reports, ['agent-hooks:refresh']);
});

test('an outdated OpenCode plugin is rewritten under a temporary HOME; missing and unmanaged are untouched', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-refresh-hooks-'));
  const prev = process.env.HOME;
  process.env.HOME = dir;
  try {
    const ai = require('../lib/agent-hooks-installer');
    const { PLUGIN_SOURCE, MANAGED_LINE } = require('../lib/agent-hooks-opencode-plugin');
    const file = path.join(dir, '.config', 'opencode', 'plugins', 'ctm-status.js');
    const run = () => refreshOutdatedHooks({ agents: ['opencode'], port: 3456, hookStatus: ai.hookStatus, install: ai.install, log: () => {} });
    assert.deepEqual(run(), []);
    assert.equal(fs.existsSync(file), false, 'missing is untouched');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '// user file\nexport default {}\n');
    assert.deepEqual(run(), []);
    assert.equal(fs.readFileSync(file, 'utf8'), '// user file\nexport default {}\n');
    fs.writeFileSync(file, `${MANAGED_LINE}\n// old body\n`);
    assert.deepEqual(run(), ['opencode']);
    assert.equal(fs.readFileSync(file, 'utf8'), PLUGIN_SOURCE);
  } finally {
    process.env.HOME = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function runtimeFixture(primary, existingDir) {
  const dir = existingDir || fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-auto-runtime-'));
  const f = { dir, refreshed: [], broadcasts: [], handlers: [], reports: [], opts: {} };
  f.runtime = createAgentAutoUpdateRuntime({
    configDir: dir, port: 3456, isPrimary: () => primary,
    agentVersionService: { setUpgradeJobEndHandler: (fn) => f.handlers.push(fn), getAgentVersionStatus: async () => ({ agents: {} }), startUpgradeJob: async () => ({}), listUpgradeJobs: () => ({ jobs: [] }) },
    versionOptions: () => ({}),
    broadcastDataChanged: (...a) => { if (f.opts.broadcastThrows) throw new Error('bc'); f.broadcasts.push(a); }, sessions: new Map(), isLive: () => true,
    report: (l) => f.reports.push(l), log: () => {},
    refreshImpl: ({ agents, isPrimary: p }) => { if (f.opts.refreshThrows) throw new Error('rf'); if (p) f.refreshed.push(agents); },
  });
  return f;
}

test('a non-primary instance never starts the updater or registers the job-end handler', () => {
  const f = runtimeFixture(false);
  try { f.runtime.start(); assert.deepEqual(f.handlers, []); } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('job end broadcasts, and refreshes only the upgraded agent on outcome updated (primary only)', () => {
  const f = runtimeFixture(true);
  try {
    f.runtime.onJobEnd({ agent: 'codex', outcome: 'already_current', trigger: 'user' });
    assert.deepEqual(f.refreshed, []);
    f.runtime.onJobEnd({ agent: 'codex', outcome: 'updated', trigger: 'user' });
    assert.deepEqual(f.refreshed, [['codex']]);
    assert.equal(f.broadcasts.length, 2);
    assert.deepEqual(f.broadcasts[0], ['agent-versions', 'changed']);
    const np = runtimeFixture(false);
    np.runtime.onJobEnd({ agent: 'codex', outcome: 'updated' });
    assert.deepEqual(np.refreshed, []);
    fs.rmSync(np.dir, { recursive: true, force: true });
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('any job that ends updated clears that agent\'s deferral; other outcomes and agents keep theirs', async () => {
  const f = runtimeFixture(true);
  try {
    const file = au.createStateFile(path.join(f.dir, 'agent-auto-update.json'));
    await file.writeDeferral('codex', { version: '2.0.0', liveCount: 3 });
    await file.writeDeferral('claude-code', { version: '9.0.0', liveCount: 1 });
    assert.equal(f.runtime.onJobEnd({ agent: 'codex', outcome: 'already_current', trigger: 'user' }), undefined);
    assert.ok((await file.read()).deferrals.codex, 'a no-change job keeps the deferral');
    await f.runtime.onJobEnd({ agent: 'codex', outcome: 'updated', trigger: 'user' });
    const state = await file.read();
    assert.equal(state.deferrals.codex, undefined, 'a user Upgrade that landed clears the deferral');
    assert.equal(state.deferrals['claude-code'].version, '9.0.0', 'another agent is untouched');
    assert.equal(f.broadcasts.length, 3, 'one broadcast per job end, plus one after the deferral is cleared');
    assert.deepEqual(f.reports, []);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('the auto-update route defaults off with no file, persists across a new runtime on the same dir, rejects non-booleans', async () => {
  const f = runtimeFixture(true);
  try {
    const send = (res, status, payload) => { res.out = { status, payload }; return res; };
    const call = async (runtime, method, body) => {
      const res = {};
      await runtime.handleRoute({ method }, res, { readJsonRequestBody: async () => body, sendJsonResponse: send });
      return res.out;
    };
    assert.deepEqual(await call(f.runtime, 'GET'), { status: 200, payload: { ok: true, enabled: false, attempts: {}, deferrals: {} } });
    assert.equal((await call(f.runtime, 'POST', { enabled: 'yes' })).status, 400);
    assert.equal((await call(f.runtime, 'POST', { enabled: true })).payload.enabled, true);
    const again = runtimeFixture(true, f.dir);
    assert.equal((await call(again.runtime, 'GET')).payload.enabled, true);
    assert.equal(await again.runtime.isEnabled(), true);
    assert.equal(fs.statSync(path.join(f.dir, 'agent-auto-update.json')).mode & 0o777, 0o600);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('the route hands the card the recorded deferral, and an empty object when there is none', async () => {
  const f = runtimeFixture(true);
  try {
    const send = (res, status, payload) => { res.out = { status, payload }; return res; };
    const call = async (method) => {
      const res = {};
      await f.runtime.handleRoute({ method }, res, { readJsonRequestBody: async () => null, sendJsonResponse: send });
      return res.out;
    };
    assert.deepEqual((await call('GET')).payload.deferrals, {});
    // The tick's own writer, on the state file the runtime serves (temp dir; injected clock).
    const file = au.createStateFile(path.join(f.dir, 'agent-auto-update.json'), { now: () => 4242 });
    await file.writeDeferral('codex', { version: '0.999.0', liveCount: 9 });
    const got = await call('GET');
    assert.deepEqual(got.payload.deferrals, { codex: { version: '0.999.0', since: 4242, liveCount: 9 } });
    assert.equal(got.payload.ok, true);
    // The runtime hands the tick the same two helpers the state file exposes: the count comes from
    // the shared liveSessionsFor (the predicate the user-click ask uses), not a second derivation.
    const RUNTIME = fs.readFileSync(path.join(__dirname, '..', 'lib', 'agent-auto-update-runtime.js'), 'utf8');
    assert.match(RUNTIME, /liveSessionCount: \(agent\) => autoUpdate\.liveSessionsFor\(sessions, isLive, agent\)\.length/);
    assert.match(RUNTIME, /writeDeferral: \(agent, d\) => stateFile\.writeDeferral\(agent, d\)/);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('job end: a failing broadcast does not skip the hook refresh and vice versa', () => {
  const f = runtimeFixture(true);
  try {
    f.opts.broadcastThrows = true;
    f.runtime.onJobEnd({ agent: 'codex', outcome: 'updated' });
    assert.deepEqual(f.refreshed, [['codex']]);
    f.opts.broadcastThrows = false; f.opts.refreshThrows = true;
    f.runtime.onJobEnd({ agent: 'codex', outcome: 'updated' });
    assert.equal(f.broadcasts.length, 1);
    assert.deepEqual(f.reports, ['agent-auto-update:job-end', 'agent-auto-update:job-end']);
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});

test('server wiring: boot hands refresh to the prune, starts the runtime, routes auto-update', () => {
  assert.match(SERVER, /refresh: \(\) => _agentAutoUpdate\.refreshHooks\(\)/);
  assert.match(SERVER, /_agentAutoUpdate\.start\(\);/);
  assert.match(SERVER, /isPrimary: \(\) => isPrimaryInstance\(\{ configDir: CONFIG_DIR \}\)/);
  assert.match(SERVER, /_agentAutoUpdate\.handleRoute\(req, res/);
  const models = fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'models.js'), 'utf8');
  assert.match(models, /\/api\/models\/agent-versions\/auto-update/);
});

// ── a user-triggered upgrade names the live sessions it will break ──
// The click path now shares the auto tick's live-session predicate
// (lib/agent-auto-update.js LIVE_SENSITIVE_MODES + liveAgentIds). Every test below restores the
// no-op default in `finally`, so no other test in this file sees an injected session set.
const LIVE_CODEX_SESSIONS = [{ id: 'sess-1', title: 'Codex lead', agent: 'codex' }];

function withLiveSessions(sessionsByAgent = {}) {
  svc.configureLiveSessions({
    liveSessionAgents: () => new Set(Object.keys(sessionsByAgent).filter((id) => (sessionsByAgent[id] || []).length)),
    liveSessionsFor: (agentId) => sessionsByAgent[agentId] || [],
  });
}

// The layout of a cask install: codex from the Homebrew cask.
async function caskCodexStatus() {
  const { status } = await rowFor('codex', 'codex', '/opt/homebrew/bin/codex', '/opt/homebrew/Caskroom/codex/0.158.0/bin/codex', {
    existsImpl: (p) => p === '/opt/homebrew/bin/brew',
  });
  return status;
}

test('a live-sensitive plan names the live sessions; none live is liveSensitive with an empty list', async () => {
  const status = await caskCodexStatus();
  try {
    withLiveSessions({ codex: LIVE_CODEX_SESSIONS });
    const live = svc.buildUpgradePlan('codex', status);
    // The plan's install mode has always been `commandKind` (the prose calls it
    // `plan.upgradeMode`); liveSensitive is derived from it, never duplicated as a new field.
    assert.equal(live.commandKind, 'homebrew-cask');
    assert.equal(live.liveSensitive, true);
    assert.deepEqual(live.liveSessions, LIVE_CODEX_SESSIONS);

    // The per-call dependency object is the same shape as the injected one.
    const explicit = svc.buildUpgradePlan('codex', status, { liveSessionAgents: () => new Set(['codex']), liveSessionsFor: () => LIVE_CODEX_SESSIONS });
    assert.equal(explicit.liveSensitive, true);
    assert.deepEqual(explicit.liveSessions, LIVE_CODEX_SESSIONS);

    withLiveSessions({});
    const idle = svc.buildUpgradePlan('codex', status);
    assert.equal(idle.liveSensitive, true, 'the install mode is still live-sensitive');
    assert.deepEqual(idle.liveSessions, [], 'nothing to name when no session of this agent is live');
  } finally { svc.configureLiveSessions(); }
});

test('an agent on a non-live-sensitive mode is never liveSensitive, live session or not', async () => {
  const p = '/Users/example/.opencode/bin/opencode';
  const { row, status } = await rowFor('opencode', 'opencode', p, p);
  assert.equal(row.upgradeMode, 'self-update', 'the status row keeps its upgradeMode');
  try {
    withLiveSessions({ opencode: [{ id: 'o1', title: 'opencode', agent: 'opencode' }] });
    const plan = svc.buildUpgradePlan('opencode', status);
    assert.equal(plan.liveSensitive, false);
    assert.deepEqual(plan.liveSessions, []);
  } finally { svc.configureLiveSessions(); }
});

test('startUpgradeJob refuses upgrade_live_sessions without confirmLive and creates no job row', async () => {
  const fx = await jobFixture('codex', 'codex', '/opt/homebrew/bin/codex', {
    realpath: '/opt/homebrew/Caskroom/codex/0.158.0/bin/codex',
    existsImpl: (q) => q === '/opt/homebrew/bin/brew',
  });
  try {
    withLiveSessions({ codex: LIVE_CODEX_SESSIONS });
    const before = svc.listUpgradeJobs().jobs.length;
    const res = await svc.startUpgradeJob('codex', fx.jobOpts);
    assert.deepEqual(res, { ok: false, error: 'upgrade_live_sessions', liveSessions: LIVE_CODEX_SESSIONS });
    assert.equal(fx.spawn.calls.length, 0, 'the updater was never spawned');
    assert.equal(svc.listUpgradeJobs().jobs.length, before, 'no job row was created');
  } finally { svc.configureLiveSessions(); }
});

test('startUpgradeJob starts the job when the caller confirms, and the job-end log carries liveSessions=N', async () => {
  const fx = await jobFixture('codex', 'codex', '/opt/homebrew/bin/codex', {
    realpath: '/opt/homebrew/Caskroom/codex/0.158.0/bin/codex',
    existsImpl: (q) => q === '/opt/homebrew/bin/brew',
  });
  fx.jobOpts.skipRefresh = true;
  try {
    withLiveSessions({ codex: LIVE_CODEX_SESSIONS });
    const { job } = await svc.startUpgradeJob('codex', fx.jobOpts, { confirmLive: true });
    assert.equal(job.agent, 'codex');
    assert.equal(fx.spawn.calls.length, 1);
    fx.spawn.calls[0].child.emit('close', 0, null);
    await settled(job.id);
    assert.ok(fx.logs.some((l) => /liveSessions=1/.test(l)), `a job-end line carries the count: ${JSON.stringify(fx.logs)}`);
  } finally { svc.configureLiveSessions(); }
});

test('a job with no live sessions logs liveSessions=0', async () => {
  const fx = await jobFixture('codex', 'codex', '/opt/homebrew/bin/codex', {
    realpath: '/opt/homebrew/Caskroom/codex/0.158.0/bin/codex',
    existsImpl: (q) => q === '/opt/homebrew/bin/brew',
  });
  fx.jobOpts.skipRefresh = true;
  const { job } = await svc.startUpgradeJob('codex', fx.jobOpts);
  fx.spawn.calls[0].child.emit('close', 0, null);
  await settled(job.id);
  assert.ok(fx.logs.some((l) => /liveSessions=0/.test(l)), `expected liveSessions=0: ${JSON.stringify(fx.logs)}`);
});

test('the wait:true form refuses the same way', async () => {
  const status = await caskCodexStatus();
  const exec = (command, args, options, cb) => { cb(null, '0.159.0\n', ''); return { stdin: null }; };
  try {
    withLiveSessions({ codex: LIVE_CODEX_SESSIONS });
    const res = await svc.upgradeAgentVersion('codex', { statusPayload: status, execFileImpl: exec, skipRefresh: true });
    assert.deepEqual(res, { ok: false, error: 'upgrade_live_sessions', liveSessions: LIVE_CODEX_SESSIONS });
  } finally { svc.configureLiveSessions(); }
});

test('the auto tick path never passes through the click guard — a deferred live agent starts nothing', async () => {
  // The tick's own deferral (lib/agent-auto-update.js) is what protects the automatic path; the
  // click guard added here only ever runs with a confirmLive argument. An automatic job
  // (no third argument) for an agent with no live sessions is untouched.
  const fx = await jobFixture('codex', 'codex', '/opt/homebrew/bin/codex', {
    realpath: '/opt/homebrew/Caskroom/codex/0.158.0/bin/codex',
    existsImpl: (q) => q === '/opt/homebrew/bin/brew',
  });
  fx.jobOpts.skipRefresh = true;
  fx.jobOpts.trigger = 'auto';
  const { job } = await svc.startUpgradeJob('codex', fx.jobOpts);
  assert.equal(job.trigger, 'auto');
  fx.spawn.calls[0].child.emit('close', 0, null);
  await settled(job.id);
});

test('server wiring: the plan route shares the tick predicate and the POST forwards confirmLive with a 409', () => {
  assert.match(SERVER, /const \{ liveAgentIds, liveSessionsFor \} = require\('\.\/lib\/agent-auto-update'\);/);
  assert.match(SERVER, /agentVersionService\.configureLiveSessions\(\{[\s\S]{0,400}liveSessionsFor:/);
  assert.match(SERVER, /const confirmLive = body && body\.confirmLive === true;/);
  assert.match(SERVER, /agentVersionService\.startUpgradeJob\(agent, baseOptions, \{ confirmLive \}\)/);
  assert.match(SERVER, /result && result\.error === 'upgrade_live_sessions'[\s\S]{0,120}409/);
});

test('the dialog treats only a live-sensitive plan with named sessions as needing the confirm', () => {
  const vm = require('node:vm');
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app', 'coding-agent-upgrade.js'), 'utf8');
  const context = { escHtml: (s) => String(s == null ? '' : s) };
  vm.runInNewContext(src + '\nthis.needsConfirm = _codingAgentUpgradePlanNeedsLiveConfirm;this.blockHtml = _codingAgentUpgradeLiveSessionBlockHtml;', context);
  assert.equal(context.needsConfirm({ liveSensitive: true, liveSessions: LIVE_CODEX_SESSIONS }), true);
  assert.equal(context.needsConfirm({ liveSensitive: true, liveSessions: [] }), false);
  assert.equal(context.needsConfirm({ liveSensitive: false, liveSessions: LIVE_CODEX_SESSIONS }), false);
  assert.equal(context.needsConfirm(null), false);
  assert.equal(context.blockHtml('Codex', []), '', 'an empty list renders nothing — the dialog is byte-identical');
  const html = context.blockHtml('Codex', LIVE_CODEX_SESSIONS);
  assert.match(html, /Live Codex sessions that will lose their command helper until relaunched:/);
  assert.match(html, /Codex lead/);
  assert.match(html, /Upgrade anyway/);
  assert.match(html, /coding-agent-upgrade-confirm-live/);
});

// The AI Providers deferral line. Same vm technique as the live-confirm renderer tests:
// the client module is evaluated with its two ambient helpers stubbed, then the renderer is called.
test('the card renders the deferral line above the attempt line, and nothing extra without one', () => {
  const vm = require('node:vm');
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app', 'coding-agent-upgrade.js'), 'utf8');
  const context = {
    escHtml: (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    timeAgo: () => '3 days ago',
  };
  vm.runInNewContext(src + '\nthis.setAutoUpdate = function(m) { _modelsAutoUpdate = m; };this.attemptHtml = _modelsCodingAgentAutoAttemptHtml;', context);

  context.setAutoUpdate({ enabled: true, attempts: { codex: { version: '0.999.0', at: 111, outcome: 'failed' } } });
  assert.equal(context.attemptHtml('codex'),
    '<div data-agent-auto-attempt style="font-size:11px;color:var(--fg-dim,#565f89);line-height:1.4;margin-top:6px;">Auto-update: failed for 0.999.0, 3 days ago</div>',
    'with no deferral the output is byte-identical to the attempt line alone');

  context.setAutoUpdate({ enabled: true, attempts: {}, deferrals: { codex: { version: '0.169.0', since: 222, liveCount: 9 } } });
  const deferred = context.attemptHtml('codex');
  assert.match(deferred, /data-agent-auto-deferred/);
  assert.match(deferred, /Auto-update: 0\.169\.0 deferred since 3 days ago — 9 live sessions running\. Use Upgrade to update now\./);
  assert.doesNotMatch(deferred, /data-agent-auto-attempt/, 'no attempt yet: the deferral line stands alone');
  assert.equal(context.attemptHtml('opencode'), '', 'only the deferred agent grows a line');

  context.setAutoUpdate({ enabled: true, attempts: {}, deferrals: { codex: { version: '0.169.0', since: 222, liveCount: 1 } } });
  assert.match(context.attemptHtml('codex'), /1 live session running\./);
  assert.doesNotMatch(context.attemptHtml('codex'), /1 live sessions/);

  context.setAutoUpdate({ enabled: true, attempts: { codex: { version: '0.169.0', at: 111, outcome: 'started' } }, deferrals: { codex: { version: '0.169.0', since: 222, liveCount: 9 } } });
  const both = context.attemptHtml('codex');
  assert.ok(both.indexOf('data-agent-auto-deferred') < both.indexOf('data-agent-auto-attempt'), 'the deferral line comes before the attempt line');

  context.setAutoUpdate({ enabled: true, attempts: {}, deferrals: { codex: { version: '<img src=x>', since: 222, liveCount: 2 } } });
  assert.match(context.attemptHtml('codex'), /&lt;img src=x&gt; deferred since/, 'the version is escaped');
});

test('the batch "Review and upgrade" row renders from the 409 payload and keeps the session names', () => {
  const vm = require('node:vm');
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app', 'coding-agent-upgrade.js'), 'utf8');
  const context = { escHtml: (s) => String(s == null ? '' : s), _codingAgentUpgradeAgentName: (id) => (id === 'codex' ? 'Codex' : id) };
  vm.runInNewContext(src + '\nthis.rowHtml = _codingAgentUpgradeLiveConfirmRowHtml;this.entryId = _codingAgentUpgradeLiveConfirmEntryId;', context);
  assert.equal(context.rowHtml(''), '', 'no agent id, no row');
  assert.equal(context.entryId('codex'), 'codex');
  assert.equal(context.entryId({ id: 'codex' }), 'codex');
  assert.equal(context.entryId(null), '');
  const html = context.rowHtml({ id: 'codex', liveSessions: LIVE_CODEX_SESSIONS });
  assert.match(html, /data-confirm-live-agent="codex"/);
  assert.match(html, /Review and upgrade/);
  assert.match(html, /Codex lead/, 'the row subtitle carries the live session titles from the 409');
});

test('"Update all" POSTs every agent unchanged and turns the server 409 into a review row', () => {
  const MODELS = require('../bin/frontend-source').readFrontendSource('js/app/models-tab.js');
  // The batch path never decides for itself: no plan pre-fetch, no local live predicate.
  assert.doesNotMatch(MODELS, /_modelsCodingAgentLiveConfirmIds/);
  assert.doesNotMatch(MODELS, /agent-versions\/plan\?agent=/);
  assert.doesNotMatch(MODELS, /_codingAgentUpgradePlanNeedsLiveConfirm/);
  assert.match(MODELS, /upgradeRes\.status === 409 && upgradeData && upgradeData\.error === 'upgrade_live_sessions'/);
  assert.match(MODELS, /result\.liveConfirm[\s\S]{0,80}_codingAgentUpgradeDialogLiveConfirmIds\.push/);
  assert.match(MODELS, /liveConfirmEntries\.map\(_codingAgentUpgradeLiveConfirmRowHtml\)/);
});


// The live-sensitive predicate moves from module-private to exported so the
// user-click upgrade path (lib/agent-version-service.js) can share the auto tick's rule. Behaviour
// is unchanged: the export is the same Set the tick already reads.

test('LIVE_SENSITIVE_MODES is exported and names the install modes a running session executes from', () => {
  assert.ok(au.LIVE_SENSITIVE_MODES instanceof Set, 'exported as a Set');
  assert.deepEqual([...au.LIVE_SENSITIVE_MODES].sort(), ['homebrew', 'homebrew-cask', 'npm-global']);
  assert.equal(au.LIVE_SENSITIVE_MODES.has('self-update'), false);
});

test('exporting the predicate does not change the tick — a live-sensitive mode with a live agent still defers', async () => {
  const state = { rows: { codex: { hasUpdate: true, canUpgrade: true, upgradeMode: 'homebrew-cask', installedVersion: '1.0.0', latestVersion: '2.0.0' } }, started: [] };
  const updater = au.createAutoUpdater({
    getStatus: async () => ({ agents: state.rows }),
    startJob: async (a) => { state.started.push(a); return { job: {} }; },
    hasRunningJob: () => false,
    liveSessionAgents: () => new Set(['codex']),
    isEnabled: () => true,
    readAttempts: () => ({}),
    writeAttempts: () => {},
    report: () => {},
    log: () => {},
  });
  assert.deepEqual(await updater.tick(), [{ agent: 'codex', action: 'deferred_live_sessions' }]);
  assert.deepEqual(state.started, []);
});

// A `.cmd` agent shim cannot be execFile'd directly on win32 (Node
// throws EINVAL), so the probe goes through the seam's %ComSpec% wrapper; and one agent's failed probe
// must fail only its own row, never the whole endpoint.
test('the win32 `.cmd` probe is ComSpec-wrapped, and one bad probe fails only its own row', async () => {
  const seen = [];
  const opts = baseOpts({ platform: 'win32', agents: { codex: entry('C:\\npm\\codex.cmd'), claude: entry('C:\\npm\\claude.cmd') },
    extra: { env: { Path: 'C:\\npm', PATHEXT: '.CMD', ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      execFileImpl: (command, args, options, cb) => { seen.push({ command, args, options });
        if (args.some((a) => String(a).includes('codex'))) throw Object.assign(new Error('spawn EINVAL'), { code: 'EINVAL' });
        cb(null, '9.9.9\n', ''); return { stdin: null }; } } });
  opts.agentIds = ['codex', 'claude-code'];
  const status = await svc.checkAgentVersions(opts);
  assert.equal(status.ok, true, 'one row never fails the endpoint');
  assert.equal(status.agents['claude-code'].installedVersion, '9.9.9');
  assert.match(String(status.agents.codex.versionError), /spawn EINVAL/);
  const probe = seen.find((call) => call.args[0] === '/d');
  assert.equal(probe.command, 'C:\\Windows\\System32\\cmd.exe', 'the `.cmd` probe is wrapped for ComSpec');
  assert.deepEqual(probe.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.match(probe.args[3], /codex\.cmd/);
  assert.equal(probe.options.windowsVerbatimArguments, true);
});
