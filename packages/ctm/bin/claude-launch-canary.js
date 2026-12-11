#!/usr/bin/env node
'use strict';

// The on-demand form of the Claude launch canary. It runs ONE real `claude` launch in throwaway
// directories (see lib/claude-launch-canary.js) and prints the verdict -- nothing else is touched.
//
//   node bin/claude-launch-canary.js [--binary PATH] [--deadline-ms N] [--json] [--record]
//
// `--record` is the ONLY write: it upserts `<dataDir>/agent-canary.json` (the same record the 6-hour
// trigger keeps). Without it this command is read-only and lives entirely in os.tmpdir().
//
// The installed version is read HERE (`<binary> --version`), one child, because the canary library
// takes the version as an input; the runtime form passes the version its version service resolved.
//
// Exit codes: 0 pass, 1 fail, 2 unmeasured (a login screen, a spawn failure, or an early exit --
// nothing was measured, which is not a verdict about the installed version).

const path = require('node:path');
const fsPromises = require('node:fs').promises;
const { execFile } = require('node:child_process');

const { runClaudeLaunchCanary, DEFAULT_DEADLINE_MS } = require('../lib/claude-launch-canary');
const { parseVersionText } = require('../lib/agent-version-service');

const EXIT = { pass: 0, fail: 1, unmeasured: 2 };
const VERSION_TIMEOUT_MS = 5000;

// Gap A:
// `runClaudeLaunchCanary` -> `ensureClaudeFoldersTrust` -> `writeTrustRows` acquires the
// client-config lock (lib/claude-folder-trust.js), and on win32 the lock admits a directory by
// containment in a root THIS process verified at boot (`packages/shared/platform/secure-fs.js`
// `assertPrivate`). No root was registered here, so the win32 canary lock acquire refused with
// `ROOTS_UNVERIFIED`. This process copies the registration `packages/agent/server.js:20`,
// `packages/ctm/server.js:17` and `packages/installer/bin/mcp-inject.js` (`verifyMcpBootRoots`)
// already do, resolving the home through the LOCK's own resolver so the verified root is exactly
// the directory the lock will then resolve. On POSIX `verifyBootRoots` returns
// `{ skipped: 'posix' }` untouched.
//
// A failure is a TYPED refusal (the lock's own "unavailable" code, one call later), never a raw
// throw: its `step` says WHERE without carrying a path or a SID.
// The CLI's single loader for the lock module: the ONE module instance whose `resolveHomeDirectory`
// names the root this process verifies and whose own admission then admits the launch's writes
// (`loadClientConfigLock()` here -> `lib/claude-folder-trust.js:129` -> the same `require`). Exported
// so the acceptance test drives that exact instance without spelling the agent project's directory in a
// test file (tools/layout-literal-lint.js: a test literal containing `packages/agent/` is a ratchet site).
function loadClientConfigLock() {
  return require('@memda/agent/lib/client-config-lock');
}

function verifyCanaryCliBootRoots(opts = {}) {
  const { resolveHomeDirectory } = loadClientConfigLock();
  const home = resolveHomeDirectory({ homeDir: opts.homeDir });
  try {
    return require('@memda/shared/platform/secure-fs.js').verifyBootRoots({
      platform: opts.platform || process.platform,
      dataRoot: path.join(home, '.memda'),
      home,
      runSync: opts.runSync,
      fs: opts.fs,
    });
  } catch {
    // The native failure is reported as the lock's own refusal, not re-thrown: its detail names a
    // path or a SID. `lock_ancestor` is the lock phase whose admission this registration satisfies.
    const { ClientConfigError } = require('@memda/agent/lib/mcp-client-config');
    throw new ClientConfigError('CLIENT_CONFIG_LOCK_UNAVAILABLE', { step: 'lock_ancestor' });
  }
}

// The canary takes the installed version as an INPUT (lib/claude-launch-canary.js starts no
// `--version` child of its own, so it is not a second process-role surface). A CLI is the right
// place for this: it reads the version of the very binary it is about to probe.
function readInstalledVersion(binary, { execFileImpl = execFile, timeoutMs = VERSION_TIMEOUT_MS, env = process.env } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      execFileImpl(binary, ['--version'], { timeout: timeoutMs, env }, (error, stdout, stderr) => {
        finish(error ? '' : parseVersionText(String(stdout || ''), String(stderr || '')));
      });
    } catch {
      // HANDLE: a binary that cannot even be spawned has no readable version; the canary itself
      // reports why the launch did not measure.
      finish('');
    }
  });
}

function parseArgs(argv) {
  const opts = { binary: 'claude', deadlineMs: DEFAULT_DEADLINE_MS, json: false, record: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (arg === '--json') opts.json = true;
    else if (arg === '--record') opts.record = true;
    else if (arg === '--binary') opts.binary = String(argv[++i] || '');
    else if (arg === '--deadline-ms') opts.deadlineMs = Number(argv[++i]) || DEFAULT_DEADLINE_MS;
    else if (arg === '--help' || arg === '-h') opts.help = true;
  }
  return opts;
}

function usage() {
  return [
    'usage: node bin/claude-launch-canary.js [--binary PATH] [--deadline-ms N] [--json] [--record]',
    '  runs ONE real Claude launch in throwaway dirs and prints the verdict',
    '  exit 0 pass / 1 fail / 2 unmeasured',
  ].join('\n');
}

// The same record shape the runtime keeps: { version, verdict, at, screen, reason }.
async function recordVerdict(result) {
  const { getDataDir } = require('../lib/data-dir');
  const file = path.join(getDataDir(), 'agent-canary.json');
  const record = {
    version: String(result.version || ''),
    verdict: String(result.verdict || 'unmeasured'),
    at: Date.now(),
    screen: String(result.screen || ''),
    reason: String(result.reason || ''),
  };
  await fsPromises.mkdir(path.dirname(file), { recursive: true });
  await fsPromises.writeFile(file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  return file;
}

async function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  const version = await readInstalledVersion(opts.binary);
  verifyCanaryCliBootRoots();
  const result = await runClaudeLaunchCanary({ binary: opts.binary, deadlineMs: opts.deadlineMs, version });
  if (opts.record) {
    try {
      result.recorded = await recordVerdict(result);
    } catch (error) {
      // REPORT: a refused record write must not hide the measurement the command just made.
      result.recordError = String((error && (error.code || error.message)) || 'record_failed');
    }
  }
  if (opts.json) process.stdout.write(`${JSON.stringify(result)}\n`);
  else {
    process.stdout.write(`[claude-canary] ${String(result.verdict).toUpperCase()} `
      + `version=${result.version || '?'} reason=${result.reason} ms=${result.ms}\n`);
    if (result.verdict === 'fail' && result.screen) process.stdout.write(`${result.screen}\n`);
  }
  return EXIT[result.verdict] ?? 1;
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => { process.exitCode = code; })
    .catch((error) => {
      // REPORT: an unexpected crash still names itself; the verdict vocabulary stays pass/fail/unmeasured.
      process.stderr.write(`[claude-canary] error: ${String((error && (error.stack || error.message)) || error)}\n`);
      process.exitCode = 2;
    });
}

module.exports = { parseArgs, recordVerdict, readInstalledVersion, main, verifyCanaryCliBootRoots, loadClientConfigLock };
