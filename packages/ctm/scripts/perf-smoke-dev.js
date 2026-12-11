#!/usr/bin/env node
'use strict';

const path = require('node:path');
const { once } = require('node:events');
const { spawn, spawnSync } = require('node:child_process');

const PRIMARY_PORTS = new Set([3456, 3457]);
const DEFAULT_BOOT_TIMEOUT_MS = 7_200_000;
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const DEV_SCRIPT = require('@memda/shared/repo-root').binScript('dev.sh', __dirname, { root: REPO_ROOT });
const SMOKE_SCRIPT = path.join(__dirname, 'perf-smoke.js');

function usage() {
  return 'Usage: npm run perf-smoke -- [--refresh|--fresh] [--port 4456] [--boot-timeout-ms 7200000] [perf-smoke options]';
}

function parseInteger(value, flag, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new Error(`${flag} must be an integer from ${min} to ${max}`);
  }
  return number;
}

function validatePort(port) {
  const number = parseInteger(port, '--port', { min: 1, max: 65533 });
  if (PRIMARY_PORTS.has(number) || PRIMARY_PORTS.has(number + 1)) {
    const primary = PRIMARY_PORTS.has(number) ? number : number + 1;
    throw new Error(`perf smoke refuses primary port ${primary}`);
  }
  return number;
}

function parseArgs(argv, env = process.env) {
  const options = {
    mode: 'refresh',
    port: env.DEV_CTM_PORT ? validatePort(env.DEV_CTM_PORT) : null,
    bootTimeoutMs: DEFAULT_BOOT_TIMEOUT_MS,
    smokeArgs: [],
  };
  let explicitMode = null;
  const valueFlags = new Set(['--idle-ms', '--storm-ms', '--concurrency', '--synthetic-block-ms']);
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--help' || flag === '-h') return { help: true };
    if (flag === '--refresh' || flag === '--fresh') {
      const mode = flag.slice(2);
      if (explicitMode && explicitMode !== mode) throw new Error('only one boot mode may be selected');
      explicitMode = mode;
      options.mode = mode;
      continue;
    }
    if (flag === '--port') {
      options.port = validatePort(argv[index + 1]);
      index += 1;
      continue;
    }
    if (flag === '--boot-timeout-ms') {
      options.bootTimeoutMs = parseInteger(argv[index + 1], flag, { min: 1_000, max: 24 * 60 * 60 * 1000 });
      index += 1;
      continue;
    }
    if (flag === '--url') throw new Error('the fresh-boot runner owns --url; use npm run perf-smoke:target for an existing dev instance');
    if (valueFlags.has(flag)) {
      if (argv[index + 1] == null) throw new Error(`${flag} requires a value`);
      options.smokeArgs.push(flag, argv[index + 1]);
      index += 1;
      continue;
    }
    throw new Error(`unknown argument: ${flag}`);
  }
  return options;
}

function resolvePort(options) {
  if (options.port != null) return options.port;
  const result = spawnSync('bash', [DEV_SCRIPT, '--print-config'], {
    cwd: REPO_ROOT,
    env: { ...process.env, DEV_CTM_PORT: '' },
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    throw new Error(`could not allocate dev port: ${(result.stderr || result.stdout || '').trim()}`);
  }
  const match = String(result.stdout).match(/^DEV_CTM_PORT=(\d+)$/m);
  if (!match) throw new Error('dev launcher did not report DEV_CTM_PORT');
  return validatePort(match[1]);
}

function launcherExited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

async function waitForReady(child, url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (launcherExited(child)) {
      throw new Error(`dev launcher exited before readiness (status=${child.exitCode}, signal=${child.signalCode || 'none'})`);
    }
    try {
      const response = await fetch(`${url}/api/diagnostics/client-health/ping`, {
        signal: AbortSignal.timeout(2_000),
      });
      if (response.ok) return;
    } catch { /* boot or snapshot still in progress */ }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error(`dev instance did not become ready within ${timeoutMs}ms`);
}

async function runSmoke(url, smokeArgs) {
  const child = spawn(process.execPath, [SMOKE_SCRIPT, '--url', url, ...smokeArgs], {
    cwd: path.dirname(SMOKE_SCRIPT),
    env: process.env,
    stdio: 'inherit',
  });
  const [status, signal] = await once(child, 'exit');
  if (status !== 0) throw new Error(`perf smoke exited with ${status ?? signal}`);
}

async function stopLauncher(child) {
  if (!child || launcherExited(child)) return;
  child.kill('SIGTERM');
  const exited = once(child, 'exit').then(() => true);
  const timedOut = new Promise(resolve => setTimeout(() => resolve(false), 30_000));
  if (await Promise.race([exited, timedOut])) return;
  child.kill('SIGKILL');
  await once(child, 'exit').catch(() => {});
}

async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(usage());
    return;
  }
  const port = resolvePort(options);
  const url = `http://127.0.0.1:${port}`;
  console.log(`[perf-smoke-dev] booting --${options.mode} instance on ${url}`);
  const launcher = spawn('bash', [DEV_SCRIPT, `--${options.mode}`, '--no-images'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      DEV_CTM_PORT: String(port),
      CTM_MANAGED_BY_LAUNCHD: '0',
      CTM_TEST_DIAGNOSTICS: '1',
      CTM_DB_CENSUS: '1',
      CTM_FS_CENSUS: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  launcher.stdout.pipe(process.stdout);
  launcher.stderr.pipe(process.stderr);
  try {
    await waitForReady(launcher, url, options.bootTimeoutMs);
    console.log(`[perf-smoke-dev] ready on ${url}`);
    await runSmoke(url, options.smokeArgs);
  } finally {
    console.log(`[perf-smoke-dev] stopping isolated dev instance on ${url}`);
    await stopLauncher(launcher);
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error(`[perf-smoke-dev] failed: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { parseArgs, resolvePort, stopLauncher, validatePort, waitForReady };
