#!/usr/bin/env node
'use strict';

// The systemd-inhibit analogue for the CTM /
// Memda restart-inhibitor registry (packages/ctm/lib/restart-inhibitors.js). Any process
// that cannot itself write a registry file — a shell, the Memda stage loop, a durable job — wraps
// its work here:
//
//   node tools/restart-inhibit.js run --scope build[,restart] --reason "<text>" [--hold 6h] -- <cmd> [args…]
//   node tools/restart-inhibit.js hold --scope build --reason "<text>" --for 12h
//   node tools/restart-inhibit.js list [--json]
//   node tools/restart-inhibit.js release <id> [--force]
//
// `CTM_DATA_DIR` / `CTM_RESTART_INHIBITOR_DIR` select the registry; both are read through the
// library (this file holds no raw `process.env.CTM_*` read of its own — tools/flag-lint.js).
//
// `main(argv, deps)` is exported so the unit test can drive every subcommand in-process with an
// injected spawn/env/stdout/stderr/process/timers — no real child process, no sleep. The defaults
// are the real ones, and `require.main === module` runs it exactly as before.

const os = require('node:os');
const fs = require('node:fs');
const { spawn: realSpawn } = require('node:child_process');
// The keeper's spawn options come from the platform seam, not a
// raw detach literal here (tools/platform-seam-lint.js pattern 17). `survivorOptions` is the seam's
// "must outlive its parent" shape (its own process group on POSIX, hidden detached console on win32)
// so the keeper detaches on every platform without this CLI spelling the POSIX-only primitive.
const { survivorOptions } = require('../packages/shared/platform/process-tree');
const lib = require('../packages/ctm/lib/restart-inhibitors');

const SELF = __filename;
const BOOLEAN_FLAGS = new Set(['json', 'force']);

// The seam the test overrides. `env` is a PARAMETER, so the CLI never reads process.env directly;
// `proc` supplies the signal hooks and exit; the timers/spawn/stdout/stderr are the rest.
function resolveDeps(overrides = {}) {
  return {
    spawn: realSpawn,
    env: process.env,
    stdout: process.stdout,
    stderr: process.stderr,
    proc: process,
    execPath: process.execPath,
    setInterval: setInterval,
    clearInterval: clearInterval,
    now: () => Date.now(),
    ...overrides,
  };
}

function usage() {
  return [
    'usage:',
    '  restart-inhibit run --scope <restart|build|memda>[,…] --reason "<text>" [--hold Ns|Nm|Nh] -- <cmd> [args…]',
    '  restart-inhibit hold --scope <restart|build|memda>[,…] --reason "<text>" --for Ns|Nm|Nh',
    '  restart-inhibit list [--json]',
    '  restart-inhibit release <id> [--force]',
  ].join('\n');
}

function exitWith(deps, code, message) {
  if (message) deps.stderr.write(`restart-inhibit: ${message}\n`);
  deps.proc.exit(code);
}

/** Parse `Ns|Nm|Nh` into milliseconds; null for anything else. */
function parseDuration(text) {
  const match = /^(\d+)([smh])$/.exec(String(text == null ? '' : text).trim());
  if (!match) return null;
  return Number(match[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[match[2]];
}

/** Duration or exit 2; refuse > 24h (the registry's own bound). */
function resolveHoldMs(deps, raw, fallback) {
  if (raw == null || raw === '') return fallback;
  const ms = parseDuration(raw);
  if (ms == null) exitWith(deps, 2, `invalid duration ${JSON.stringify(String(raw))} (use Ns|Nm|Nh)`);
  if (ms > lib.MAX_HOLD_MS) exitWith(deps, 2, `duration ${JSON.stringify(String(raw))} exceeds the 24h maximum`);
  return ms;
}

function parseFlags(argv) {
  const flags = {};
  const rest = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (typeof token === 'string' && token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq >= 0) { flags[token.slice(2, eq)] = token.slice(eq + 1); continue; }
      const name = token.slice(2);
      if (BOOLEAN_FLAGS.has(name)) { flags[name] = true; continue; }
      flags[name] = argv[index + 1];
      index += 1;
    } else {
      rest.push(token);
    }
  }
  return { flags, rest };
}

function parseScopes(deps, raw) {
  const list = String(raw == null ? '' : raw).split(',').map((token) => token.trim()).filter(Boolean);
  if (list.length === 0) exitWith(deps, 2, 'requires --scope <restart|build|memda>[,…]');
  for (const scope of list) {
    if (!lib.SCOPES.includes(scope)) exitWith(deps, 2, `unknown scope: ${scope} (known: ${lib.SCOPES.join(', ')})`);
  }
  return list;
}

function splitAtSeparator(argv) {
  const index = argv.indexOf('--');
  if (index < 0) return { before: argv, cmd: null };
  return { before: argv.slice(0, index), cmd: argv.slice(index + 1) };
}

// run: acquire with holder = THIS CLI process, spawn the command with inherited stdio, renew every
// 10 min, forward SIGTERM/SIGINT to the child, release on exit, exit with the child's code.
function cmdRun(argv, deps) {
  const { before, cmd } = splitAtSeparator(argv);
  const { flags } = parseFlags(before);
  const scopes = parseScopes(deps, flags.scope);
  const reason = flags.reason;
  if (!reason || !String(reason).trim()) return exitWith(deps, 2, 'run requires --reason "<text>"');
  const holdMs = resolveHoldMs(deps, flags.hold, lib.DEFAULT_HOLD_MS);
  if (!cmd || cmd.length === 0) return exitWith(deps, 2, 'run requires -- <cmd> [args…]');

  const dir = lib.registryDir({ env: deps.env });
  const holder = lib.selfHolder({ cmd: cmd.join(' ') });
  let entry;
  try {
    entry = lib.acquire({ scopes, reason, holdMs, holder, dir });
  } catch (error) {
    return exitWith(deps, 2, (error && error.message) || String(error));
  }

  let released = false;
  const cleanup = () => {
    if (released) return;
    released = true;
    try {
      lib.release(entry.id, { holder, dir });
    } catch (error) {
      deps.stderr.write(`restart-inhibit: release failed: ${(error && error.message) || error}\n`);
    }
  };

  let child;
  try {
    child = deps.spawn(cmd[0], cmd.slice(1), { stdio: 'inherit' });
  } catch (error) {
    cleanup();
    return exitWith(deps, 127, `spawn failed: ${(error && error.message) || error}`);
  }

  const timer = deps.setInterval(() => {
    try {
      // Renew by the caller's own --hold, never the 6 h default: a 30 m hold stays a 30 m window.
      const renewed = lib.renew(entry.id, { holdMs, holder, dir });
      if (!renewed.ok) deps.stderr.write(`restart-inhibit: renew refused: ${renewed.reason}\n`);
    } catch (error) {
      deps.stderr.write(`restart-inhibit: renew failed: ${(error && error.message) || error}\n`);
    }
  }, lib.RENEW_INTERVAL_MS);
  if (timer && typeof timer.unref === 'function') timer.unref();

  const forward = (signal) => {
    try {
      child.kill(signal);
    } catch (error) {
      deps.stderr.write(`restart-inhibit: forwarding ${signal} failed: ${(error && error.message) || error}\n`);
    }
  };
  if (deps.proc && typeof deps.proc.on === 'function') {
    deps.proc.on('SIGTERM', () => forward('SIGTERM'));
    deps.proc.on('SIGINT', () => forward('SIGINT'));
  }

  child.on('error', (error) => {
    deps.clearInterval(timer);
    cleanup();
    deps.stderr.write(`restart-inhibit: spawn failed: ${(error && error.message) || error}\n`);
    deps.proc.exit(127);
  });
  child.on('exit', (code, signal) => {
    deps.clearInterval(timer);
    cleanup();
    deps.proc.exit(code == null ? 128 + (os.constants.signals[signal] || 0) : code);
  });
}

// __keeper: the detached process `hold` spawns. Acquires with ITSELF as holder (so liveness is
// truthful), prints its id once, then ticks until the hold expires or its file is released.
function cmdKeeper(argv, deps) {
  let payload;
  try {
    payload = JSON.parse(argv[0] || '{}');
  } catch (error) {
    return exitWith(deps, 2, `keeper payload is not JSON: ${(error && error.message) || error}`);
  }
  const dir = lib.registryDir({ env: deps.env });
  let entry;
  try {
    entry = lib.acquire({
      scopes: payload.scopes,
      reason: payload.reason,
      holdMs: payload.holdMs == null ? lib.DEFAULT_HOLD_MS : payload.holdMs,
      holder: lib.selfHolder({ cmd: payload.cmd || 'restart-inhibit hold' }),
      dir,
      now: deps.now(),
    });
  } catch (error) {
    return exitWith(deps, 2, (error && error.message) || String(error));
  }
  deps.stdout.write(`${entry.id}\n`);
  const file = lib.entryPath(dir, entry.id);
  const expiresAt = Date.parse(entry.expires_at);
  const tick = () => {
    if (!fs.existsSync(file)) return deps.proc.exit(0);
    if (deps.now() >= expiresAt) {
      try {
        lib.release(entry.id, { force: true, dir });
      } catch (error) {
        deps.stderr.write(`restart-inhibit: expiry release failed: ${(error && error.message) || error}\n`);
      }
      return deps.proc.exit(0);
    }
  };
  // Deliberately NOT unref'd: the tick timer is the only thing keeping this keeper alive, which is
  // what makes the hold it wrote stay live after the parent that spawned it has exited.
  deps.setInterval(tick, 5000);
  tick();
}

// hold: spawn a detached keeper, print the id it acquired, exit 0 leaving the keeper holding.
function cmdHold(argv, deps) {
  const { flags } = parseFlags(argv);
  const scopes = parseScopes(deps, flags.scope);
  const reason = flags.reason;
  if (!reason || !String(reason).trim()) return exitWith(deps, 2, 'hold requires --reason "<text>"');
  const holdMs = resolveHoldMs(deps, flags.for, lib.DEFAULT_HOLD_MS);
  const payload = JSON.stringify({
    scopes,
    reason: String(reason).trim(),
    holdMs,
    cmd: `restart-inhibit hold --scope ${scopes.join(',')}`,
  });
  const child = deps.spawn(deps.execPath, [SELF, '__keeper', payload], { ...survivorOptions(), stdio: ['ignore', 'pipe', 'ignore'] });
  let buffer = '';
  let printed = false;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    if (printed) return;
    buffer += chunk;
    const newline = buffer.indexOf('\n');
    if (newline < 0) return;
    printed = true;
    deps.stdout.write(`${buffer.slice(0, newline)}\n`);
    if (typeof child.stdout.destroy === 'function') child.stdout.destroy();
    if (typeof child.unref === 'function') child.unref();
    deps.proc.exit(0);
  });
  child.on('error', (error) => exitWith(deps, 1, `keeper spawn failed: ${(error && error.message) || error}`));
  child.on('exit', (code) => {
    if (!printed) exitWith(deps, code == null ? 1 : code, 'keeper exited before printing an id');
  });
}

async function cmdList(argv, deps) {
  const { flags } = parseFlags(argv);
  const entries = await lib.list({ dir: lib.registryDir({ env: deps.env }) });
  if (flags.json) {
    deps.stdout.write(`${JSON.stringify(entries, null, 2)}\n`);
    return;
  }
  if (entries.length === 0) {
    deps.stdout.write('no restart inhibitors\n');
    return;
  }
  for (const entry of entries) {
    const holder = entry.holder ? `pid ${entry.holder.pid}${entry.holder.host ? `@${entry.holder.host}` : ''}` : '?';
    const note = entry.state === 'stale' ? ` (${entry.stale_reason})` : entry.state === 'invalid' ? ` (${entry.error})` : '';
    deps.stdout.write(`${entry.state}${note}  ${entry.id || '?'}  [${(entry.scopes || []).join(',')}]  ${entry.reason || ''}  ${holder}  expires ${entry.expires_at || '?'}\n`);
  }
}

function cmdRelease(argv, deps) {
  const { flags, rest } = parseFlags(argv);
  const id = rest[0];
  if (!id) return exitWith(deps, 2, 'release requires <id>');
  const result = lib.release(id, { force: flags.force === true, dir: lib.registryDir({ env: deps.env }) });
  if (result.ok) {
    deps.stdout.write(`released ${id}\n`);
    return;
  }
  deps.stderr.write(`restart-inhibit: not released (${result.reason})\n`);
  deps.proc.exit(1);
}

function main(argv, overrides = {}) {
  const deps = resolveDeps(overrides);
  const command = argv[0];
  const rest = argv.slice(1);
  switch (command) {
    case 'run': return cmdRun(rest, deps);
    case 'hold': return cmdHold(rest, deps);
    case 'list': return cmdList(rest, deps).catch((error) => exitWith(deps, 1, `list failed: ${(error && error.message) || error}`));
    case 'release': return cmdRelease(rest, deps);
    case '__keeper': return cmdKeeper(rest, deps);
    default:
      return exitWith(deps, 2, usage());
  }
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { main, cmdKeeper, parseDuration, parseFlags, parseScopes };
