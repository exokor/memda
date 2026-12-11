#!/usr/bin/env node
'use strict';

// The sanctioned way for a
// skill, probe or script to run a CLI under the sandbox env.
//
//   node tools/sandbox-cli.js env  [--home DIR]                          # print the sandbox env as JSON
//   node tools/sandbox-cli.js run  [--home DIR] [--require-claude-auth] -- <cmd> [args...]
//
// `run` spawns the child under buildSandboxCliEnv (rebuilt PATH, credential CLIs shimmed), pipes
// its stdout/stderr through a login tripwire, and exits 98 the moment a login screen or OAuth URL
// appears (the child's process group is SIGKILLed first). With --require-claude-auth the
// preflight runs before the spawn and a refusal exits 99. Otherwise the child's own code is
// returned.
//
// Library use from a probe:
//   const { buildSandboxCliEnv } = require('<repo>/shared/sandbox-cli-env');
//   const { attachToPty } = require('<repo>/packages/ctm/lib/login-tripwire');

const fs = require('node:fs');
const os = require('node:os');
const { spawn } = require('node:child_process');

const { buildSandboxCliEnv, sandboxGuardEnabled } = require('../packages/shared/sandbox-cli-env');
const { createLoginTripwire } = require('../packages/ctm/lib/login-tripwire');
const { assertClaudeAuthenticated } = require('../packages/ctm/lib/sandbox-cli-preflight');

const LOGIN_BLOCKED_EXIT = 98;
const PREFLIGHT_FAILED_EXIT = 99;
const USAGE_EXIT = 2;
const STDERR_FD = 2;
const ORPHAN_SWEEP_MS = 250;

const USAGE = [
  'usage:',
  '  node tools/sandbox-cli.js env  [--home DIR]',
  '  node tools/sandbox-cli.js run  [--home DIR] [--require-claude-auth] -- <cmd> [args...]',
].join('\n');

function parseArgs(argv) {
  const parsed = { command: null, home: null, requireClaudeAuth: false, cmd: null, args: [] };
  if (argv.length === 0) return parsed;
  parsed.command = argv[0];
  let index = 1;
  while (index < argv.length) {
    const token = argv[index];
    if (token === '--') {
      parsed.cmd = argv[index + 1] || null;
      parsed.args = argv.slice(index + 2);
      return parsed;
    }
    if (token === '--home') {
      parsed.home = argv[index + 1] || null;
      index += 2;
      continue;
    }
    if (token === '--require-claude-auth') {
      parsed.requireClaudeAuth = true;
      index += 1;
      continue;
    }
    return { ...parsed, command: null };
  }
  return parsed;
}

function buildEnv(home) {
  const baseEnv = { ...process.env };
  if (home) baseEnv.HOME = home;
  return buildSandboxCliEnv({ baseEnv, stateDir: home || undefined });
}

function killChildGroup(child) {
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch (error) {
    // REPORT: the group signal fails when the child already exited, or when it never got its own
    // process group; fall back to the pid.
    process.stderr.write(`sandbox-cli: group kill failed (${error?.code || error}); falling back to pid kill\n`);
    try {
      child.kill('SIGKILL');
    } catch (fallbackError) {
      // REPORT: the child is already gone -- nothing left to kill.
      process.stderr.write(`sandbox-cli: pid kill failed (${fallbackError?.code || fallbackError})\n`);
    }
  }
}

function runCommand({ cmd, args, env }) {
  return new Promise((resolve) => {
    let blocked = null;
    // Armed by source default; CTM_SANDBOX_CLI_GUARD=0 (the negative-control test) turns the
    // tripwire off along with the rest of the sandbox, so the guard stays provably load-bearing.
    const armed = sandboxGuardEnabled(env);
    const child = spawn(cmd, args, {
      env,
      detached: true,
      stdio: [process.stdin.isTTY ? 'inherit' : 'ignore', 'pipe', 'pipe'],
    });

    const tripwire = armed
      ? createLoginTripwire({
        onTrip: (record) => {
          blocked = record;
          // Synchronous write: this process exits immediately below, so a buffered stderr write
          // could be lost -- the exit code and the message are the contract the caller reads.
          try {
            fs.writeSync(STDERR_FD, `sandbox-cli: login attempt blocked (${record.id})\n`);
          } catch (error) {
            // expected: stderr is closed or not writable -- the 98 exit code is the contract, the message is best-effort
          }
          killChildGroup(child);
          // A process-group SIGKILL can race a fork that completes just after the signal: the
          // escaped grandchild then holds the child's stdio pipes open, which would keep this
          // process alive until that grandchild exits on its own (measured 1 hang in 60 runs of the
          // login-screen fixture). One bounded second sweep catches the escapee and exits
          // deterministically; the ref'd timer is what guarantees this process never outlives it.
          setTimeout(() => {
            killChildGroup(child);
            process.exit(LOGIN_BLOCKED_EXIT);
          }, ORPHAN_SWEEP_MS);
        },
      })
      : null;

    child.stdout.on('data', (chunk) => {
      if (tripwire) tripwire.feed(chunk);
      process.stdout.write(chunk);
    });
    child.stderr.on('data', (chunk) => {
      if (tripwire) tripwire.feed(chunk);
      process.stderr.write(chunk);
    });

    child.on('error', (error) => {
      process.stderr.write(`sandbox-cli: failed to run ${cmd}: ${error.message}\n`);
      resolve(127);
    });
    child.on('exit', (code, signal) => {
      if (blocked) {
        resolve(LOGIN_BLOCKED_EXIT);
        return;
      }
      if (code === null) {
        resolve(128 + (os.constants.signals[signal] || 0));
        return;
      }
      resolve(code);
    });
  });
}

async function main(argv) {
  const parsed = parseArgs(argv);
  if (parsed.command === 'env') {
    process.stdout.write(`${JSON.stringify(buildEnv(parsed.home), null, 2)}\n`);
    return 0;
  }
  if (parsed.command !== 'run' || !parsed.cmd) {
    process.stderr.write(`${USAGE}\n`);
    return USAGE_EXIT;
  }

  const env = buildEnv(parsed.home);
  if (parsed.requireClaudeAuth) {
    try {
      await assertClaudeAuthenticated({ env });
    } catch (error) {
      process.stderr.write(`sandbox-cli: claude preflight failed (${error?.code || 'error'}: ${error?.message || error})\n`);
      return PREFLIGHT_FAILED_EXIT;
    }
  }
  return runCommand({ cmd: parsed.cmd, args: parsed.args, env });
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
}, (error) => {
  // REPORT: an unexpected failure must not look like a successful probe run.
  process.stderr.write(`sandbox-cli: unexpected failure: ${error?.stack || error}\n`);
  process.exitCode = 1;
});
