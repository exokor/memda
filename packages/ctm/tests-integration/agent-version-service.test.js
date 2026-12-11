'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const {
  buildUpgradePlan,
  checkAgentVersions,
  compareSemver,
  getAgentVersionStatus,
  getUpgradeJob,
  listUpgradeJobs,
  normalizeSemver,
  parseVersionText,
  redactOutput,
  startUpgradeJob,
  _upgradeJobs,
} = require('../lib/agent-version-service');

function makeExecutable(dir, name) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(file, 0o755);
  return file;
}

function makeFakeExec(versions, calls) {
  return (command, args, _opts, cb) => {
    calls.push({ command, args });
    const bin = path.basename(command);
    const value = versions[bin] || '';
    cb(null, value, '');
  };
}

function makeFakeRegistry(latestByPackage, calls) {
  return async (url) => {
    calls.push(url);
    const decoded = decodeURIComponent(new URL(url).pathname.replace(/^\/+/, '').replace(/\/latest$/, ''));
    if (!Object.prototype.hasOwnProperty.call(latestByPackage, decoded)) {
      throw new Error('registry fixture missing: ' + decoded);
    }
    return { version: latestByPackage[decoded] };
  };
}

function makeFakeSpawn(calls, opts = {}) {
  return (command, args) => {
    calls.push({ command, args });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {
      child.killed = true;
      return true;
    };
    process.nextTick(() => {
      if (opts.stdout) child.stdout.write(opts.stdout);
      if (opts.stderr) child.stderr.write(opts.stderr);
      child.stdout.end();
      child.stderr.end();
      child.emit('close', Object.prototype.hasOwnProperty.call(opts, 'code') ? opts.code : 0, opts.signal || null);
    });
    return child;
  };
}

// Builds status rows through the real row builder with a fake CLI cache, registry, exec and
// filesystem probes, so plans are made from rows shaped exactly as production makes them.
async function buildStatus(installs, latestByPackage) {
  const agents = {};
  const versions = {};
  for (const [cli, { path: binPath, realpath, version }] of Object.entries(installs)) {
    agents[cli] = { available: true, stale: false, path: binPath, realpath: realpath || binPath };
    versions[cli] = version;
  }
  return checkAgentVersions({
    agentIds: Object.keys(installs).map((cli) => (cli === 'gemini' ? 'gemini-cli' : cli)),
    availabilityImpl: () => ({ ok: true, agents }),
    execFileImpl: makeFakeExec(versions, []),
    fetchJsonImpl: makeFakeRegistry(latestByPackage, []),
    accessImpl: () => {},
    existsImpl: () => false,
    platform: 'darwin',
    arch: 'arm64',
    env: { PATH: '/usr/bin' },
  });
}

function waitForJobDone(id) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 1000;
    function tick() {
      const job = getUpgradeJob(id);
      if (job && job.status !== 'running') return resolve(job);
      if (Date.now() > deadline) return reject(new Error('job did not finish'));
      setTimeout(tick, 10);
    }
    tick();
  });
}

describe('agent-version-service', () => {
  test('redacts likely secrets from upgrade output', () => {
    assert.strictEqual(redactOutput('token=sk-test0000000000000000'), 'token=[redacted]');
    assert.strictEqual(redactOutput('npm_abcdefghijklmnopqrstuvwxyz'), 'npm_[redacted]');
  });

  test('parses noisy version output and compares semver values', () => {
    assert.deepStrictEqual(normalizeSemver('v0.142.3').version, '0.142.3');
    assert.strictEqual(compareSemver('0.141.0', '0.142.3'), -1);
    assert.strictEqual(compareSemver('2.1.195', '2.1.195'), 0);
    assert.strictEqual(compareSemver('2.2.0', '2.1.195'), 1);
    assert.strictEqual(parseVersionText('codex-cli 0.141.0\n', 'warning: os error 1'), '0.141.0');
    assert.strictEqual(parseVersionText('2026.06.04-5fd875e\n', ''), '2026.06.04-5fd875e');
    assert.strictEqual(parseVersionText('', 'Cursor Agent 2026.06.04-5fd875e'), '2026.06.04-5fd875e');
  });

  test('detects update availability without treating Cursor as npm-backed', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-versions-'));
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    ['claude', 'codex', 'gemini', 'opencode', 'cursor-agent'].forEach((name) => makeExecutable(bin, name));
    const execCalls = [];
    const registryCalls = [];
    const status = await checkAgentVersions({
      cliCacheFile: path.join(root, 'cli-cache.json'),
      env: { PATH: bin },
      extraBinDirs: [],
      now: 1000,
      execFileImpl: makeFakeExec({
        claude: '2.1.195 (Claude Code)\n',
        codex: 'codex-cli 0.141.0\n',
        gemini: '0.38.2\n',
        opencode: '1.17.11\n',
        'cursor-agent': '2026.06.04-5fd875e\n',
      }, execCalls),
      fetchJsonImpl: makeFakeRegistry({
        '@anthropic-ai/claude-code': '2.1.195',
        '@openai/codex': '0.142.3',
        '@google/gemini-cli': '0.49.0',
        'opencode-ai': '1.17.11',
      }, registryCalls),
      fetchTextImpl: async () => 'install script without a build id',
    });

    // gemini has no self-update channel, so a binary outside an npm/brew prefix has no latest source.
    assert.strictEqual(status.updateCount, 1);
    assert.strictEqual(status.agents['claude-code'].status, 'current');
    assert.strictEqual(status.agents.codex.status, 'update_available');
    assert.strictEqual(status.agents.codex.hasUpdate, true);
    assert.strictEqual(status.agents['gemini-cli'].status, 'latest_unknown');
    assert.strictEqual(status.agents.opencode.status, 'current');
    assert.strictEqual(status.agents.cursor.status, 'latest_unknown');
    assert.strictEqual(status.agents.cursor.hasUpdate, false);
    assert.strictEqual(status.agents.cursor.canUpgrade, true);
    assert.strictEqual(registryCalls.some((url) => url.includes('cursor')), false);
  });

  test('uses cached status until a forced refresh', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-versions-'));
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    makeExecutable(bin, 'codex');
    let registryCalls = 0;
    const cacheFile = path.join(root, 'versions.json');
    const baseOptions = {
      cacheFile,
      cliCacheFile: path.join(root, 'cli-cache.json'),
      agentIds: ['codex'],
      env: { PATH: bin },
      extraBinDirs: [],
      execFileImpl: makeFakeExec({ codex: 'codex-cli 0.141.0\n' }, []),
      fetchJsonImpl: async () => {
        registryCalls++;
        return { version: '0.142.3' };
      },
    };

    const first = await getAgentVersionStatus({ ...baseOptions, now: 1000 });
    const second = await getAgentVersionStatus({ ...baseOptions, now: 2000 });
    const forced = await getAgentVersionStatus({ ...baseOptions, now: 3000, force: true });

    assert.strictEqual(first.cached, false);
    assert.strictEqual(second.cached, true);
    assert.strictEqual(forced.cached, false);
    assert.strictEqual(registryCalls, 2);
  });

  test('builds upgrade plans for the install each agent actually uses', async () => {
    const statusPayload = await buildStatus({
      codex: {
        path: '/opt/homebrew/bin/codex',
        realpath: '/opt/homebrew/Caskroom/codex/0.141.0/bin/codex',
        version: 'codex-cli 0.141.0\n',
      },
      gemini: {
        path: '/opt/homebrew/bin/gemini',
        realpath: '/opt/homebrew/lib/node_modules/@google/gemini-cli/bundle/gemini.js',
        version: '0.38.2\n',
      },
    }, { '@openai/codex': '0.142.3', '@google/gemini-cli': '0.49.0' });

    const codex = buildUpgradePlan('codex', statusPayload);
    assert.strictEqual(codex.command, 'brew');
    assert.deepStrictEqual(codex.args, ['upgrade', '--cask', 'codex']);
    assert.strictEqual(codex.commandKind, 'homebrew-cask');

    const gemini = buildUpgradePlan('gemini-cli', statusPayload);
    assert.strictEqual(gemini.command, 'npm');
    assert.deepStrictEqual(gemini.args, ['install', '-g', '--prefix', '/opt/homebrew', '@google/gemini-cli@latest']);
    assert.strictEqual(gemini.commandKind, 'npm-global');
  });

  test('starts upgrade jobs with streamed output and terminal snapshots', async () => {
    _upgradeJobs.clear();
    const spawnCalls = [];
    const statusPayload = await buildStatus({
      codex: { path: '/tmp/bin/codex', version: 'codex-cli 0.141.0\n' },
    }, { '@openai/codex': '0.142.3' });

    const started = await startUpgradeJob('codex', {
      statusPayload,
      skipRefresh: true,
      spawnImpl: makeFakeSpawn(spawnCalls, {
        stdout: 'downloading 10%\n',
        stderr: 'warning token=sk-test0000000000000000\n',
      }),
    });
    assert.strictEqual(started.ok, true);
    assert.strictEqual(started.job.status, 'running');
    assert.strictEqual(spawnCalls[0].command, '/tmp/bin/codex');
    assert.deepStrictEqual(spawnCalls[0].args, ['update']);

    const done = await waitForJobDone(started.job.id);
    assert.strictEqual(done.status, 'succeeded');
    const output = done.output.map((entry) => entry.text).join('');
    assert.match(output, /downloading 10%/);
    assert.doesNotMatch(output, /sk-test/);
    assert.match(output, /\[redacted\]/);
    assert.strictEqual(listUpgradeJobs().jobs.some((job) => job.id === started.job.id), true);
  });

  test('reuses a running upgrade job for the same agent', async () => {
    _upgradeJobs.clear();
    const statusPayload = await buildStatus({
      codex: { path: '/tmp/bin/codex', version: 'codex-cli 0.141.0\n' },
    }, { '@openai/codex': '0.142.3' });
    const calls = [];
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    const first = await startUpgradeJob('codex', {
      statusPayload,
      skipRefresh: true,
      spawnImpl: (command, args) => {
        calls.push({ command, args });
        return child;
      },
    });
    const second = await startUpgradeJob('codex', {
      statusPayload,
      skipRefresh: true,
      spawnImpl: makeFakeSpawn(calls),
    });
    assert.strictEqual(second.job.id, first.job.id);
    assert.strictEqual(second.job.reused, true);
    assert.strictEqual(calls.length, 1);
    child.emit('close', 0, null);
  });

  // F23-1: the endpoint (`GET /api/models/agent-versions`) once answered 400 `spawn EINVAL` when one
  // win32 `.cmd` agent could not be CreateProcess'ed directly. The probe now goes through the platform
  // seam, so a `.cmd` reaches execFile as a `%ComSpec% /d /s /c "…"` line; and a probe that still fails
  // (here, synchronously) is that ONE row's error -- the response stays 200 with every other row intact.
  test('F23-1: a win32 `.cmd` agent is probed through %ComSpec%, and one bad probe fails only its row', async () => {
    const calls = [];
    const status = await checkAgentVersions({
      agentIds: ['codex', 'claude-code'],
      platform: 'win32',
      env: { Path: 'C:\\npm', PATHEXT: '.EXE;.CMD', ComSpec: 'C:\\Windows\\System32\\cmd.exe', SystemRoot: 'C:\\Windows' },
      availabilityImpl: () => ({
        ok: true,
        agents: {
          codex: { available: true, stale: false, path: 'C:\\npm\\codex.cmd', realpath: 'C:\\npm\\codex.cmd' },
          claude: { available: true, stale: false, path: 'C:\\npm\\claude.exe', realpath: 'C:\\npm\\claude.exe' },
        },
      }),
      execFileImpl: (command, args, options, cb) => {
        calls.push({ command, args, options });
        if (String(command).toLowerCase().endsWith('cmd.exe')) {
          throw Object.assign(new Error('The filename, directory name, or volume label syntax is incorrect.'), { code: 'EINVAL' });
        }
        cb(null, '2.1.195 (Claude Code)\n', '');
        return { stdin: null };
      },
      fetchJsonImpl: async () => ({ version: '9.9.9' }),
      fetchTextImpl: async () => '',
      accessImpl: () => {},
      existsImpl: () => false,
    });

    assert.strictEqual(status.ok, true);
    assert.strictEqual(status.agents['claude-code'].installedVersion, '2.1.195');
    assert.match(String(status.agents.codex.versionError), /syntax is incorrect/);
    const probe = calls.find((call) => String(call.command).toLowerCase().endsWith('cmd.exe'));
    assert.ok(probe, 'the `.cmd` probe went out through %ComSpec%');
    assert.deepStrictEqual(probe.args.slice(0, 3), ['/d', '/s', '/c']);
    assert.match(probe.args[3], /codex\.cmd/);
    assert.strictEqual(probe.options.windowsVerbatimArguments, true);
    const direct = calls.find((call) => String(call.command).toLowerCase().endsWith('claude.exe'));
    assert.deepStrictEqual(direct.args, ['--version']);
    assert.strictEqual(direct.options.windowsVerbatimArguments, undefined);
  });

  // F23-1(b): the per-agent `Promise.all` used to let one agent's throw reject the whole response.
  // A read that throws (a broken discovery entry) is now caught per agent, so it becomes that row's
  // `error` and the endpoint still answers 200 with the other rows.
  test('F23-1: an unexpected per-agent throw is that row\'s error, never the endpoint\'s', async () => {
    const status = await checkAgentVersions({
      agentIds: ['codex', 'claude-code'],
      platform: 'win32',
      env: { Path: 'C:\\npm' },
      availabilityImpl: () => ({
        ok: true,
        agents: {
          get codex() { throw new Error('probe exploded'); },
          claude: { available: true, stale: false, path: 'C:\\npm\\claude.exe', realpath: 'C:\\npm\\claude.exe' },
        },
      }),
      execFileImpl: (command, args, options, cb) => { cb(null, '2.1.195 (Claude Code)\n', ''); return { stdin: null }; },
      fetchJsonImpl: async () => ({ version: '9.9.9' }),
      fetchTextImpl: async () => '',
      accessImpl: () => {},
      existsImpl: () => false,
    });

    assert.strictEqual(status.ok, true);
    assert.strictEqual(status.agents.codex.status, 'error');
    assert.match(String(status.agents.codex.versionError), /probe exploded/);
    assert.strictEqual(status.agents['claude-code'].installedVersion, '2.1.195');
  });

  // F23-1(a) failure path: the seam's `resolveCommand` throw is resolved as THIS command's failure, not
  // a rejection, and no process is launched. Exercises the added catch in `runCommand`.
  test('F23-1: an unresolvable win32 CLI fails its row without ever reaching execFile', async () => {
    const calls = [];
    const status = await checkAgentVersions({
      agentIds: ['codex', 'claude-code'],
      platform: 'win32',
      env: { Path: 'C:\\nonexistent', PATHEXT: '.EXE;.CMD', ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      availabilityImpl: () => ({
        ok: true,
        agents: {
          codex: { available: true, stale: false, path: 'codex', realpath: 'codex' },
          claude: { available: true, stale: false, path: 'C:\\npm\\claude.exe', realpath: 'C:\\npm\\claude.exe' },
        },
      }),
      execFileImpl: (command, args, options, cb) => { calls.push({ command, args }); cb(null, '2.1.195 (Claude Code)\n', ''); return { stdin: null }; },
      fetchJsonImpl: async () => ({ version: '9.9.9' }),
      fetchTextImpl: async () => '',
      accessImpl: () => {},
      existsImpl: () => false,
    });

    assert.strictEqual(status.ok, true);
    assert.match(String(status.agents.codex.versionError), /command not found on PATH: codex/);
    assert.ok(!calls.some((call) => String(call.command).includes('codex')), 'nothing was launched for the unresolvable CLI');
    assert.strictEqual(status.agents['claude-code'].installedVersion, '2.1.195');
  });

  test('F23-2: a win32 `.cmd` updater is spawned through %ComSpec% with windowsVerbatimArguments', async () => {
    _upgradeJobs.clear();
    const spawnCalls = [];
    const winPath = 'C:\\Users\\example\\AppData\\Roaming\\npm\\codex.cmd';
    const statusPayload = { ok: true, agents: { codex: {
      id: 'codex', cli: 'codex', name: 'Codex', available: true,
      path: winPath, realpath: winPath, otherInstalls: [],
      installedVersion: '0.141.0', latestVersion: '0.142.3', status: 'update_available',
      hasUpdate: true, canUpgrade: true, installSource: 'self-update',
      upgradeMode: 'self-update', upgradeCommand: 'codex update',
      upgradeExec: { command: winPath, args: ['update'] }, manual: null,
    } } };
    const started = await startUpgradeJob('codex', {
      statusPayload, skipRefresh: true, platform: 'win32',
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe', SystemRoot: 'C:\\Windows', PATH: 'C:\\npm' },
      spawnImpl: (command, args, options) => {
        spawnCalls.push({ command, args, options });
        const child = new EventEmitter();
        child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => true;
        process.nextTick(() => { child.stdout.end(); child.stderr.end(); child.emit('close', 0, null); });
        return child;
      },
    });
    assert.strictEqual(started.ok, true);
    assert.strictEqual(spawnCalls.length, 1);
    assert.strictEqual(spawnCalls[0].command, 'C:\\Windows\\System32\\cmd.exe');
    assert.deepStrictEqual(spawnCalls[0].args.slice(0, 3), ['/d', '/s', '/c']);
    assert.match(spawnCalls[0].args[3], /codex\.cmd/);
    assert.strictEqual(spawnCalls[0].options.windowsVerbatimArguments, true);
    assert.strictEqual((await waitForJobDone(started.job.id)).status, 'succeeded');
  });
});
