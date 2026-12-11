'use strict';
const { execFile } = require('child_process');
const { listeningPids } = require('@memda/shared/platform/proc-info');

const { isWindows } = require('@memda/shared/platform/secure-fs');

// POSIX keeps HEAD's single listing call (lsof on macOS, ss elsewhere) —
// run_shell's middleware snapshots ports before AND after every command, so no per-port probe is
// added on that hot path. win32 has no listing command in the platform seam: with no explicit
// `ports` the answer is an empty set ("nothing detected", degraded but safe); with explicit ports
// of interest each is asked through the seam's `listeningPids()`. `platform`/`run`/`env` are
// injectable so a test drives the win32 branch without PowerShell or a Windows host.
function defaultRun(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { ...options, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(error);
      else resolve({ stdout, stderr });
    });
  });
}

// The ports a platform's own listening table reports. macOS: `lsof -Fn` lines starting with 'n'
// carry the address (`n*:3000`, `n127.0.0.1:8080`). Linux: the `ss` table's `:<port>` column.
async function candidatePorts(platform, run = defaultRun) {
  const ports = [];
  if (platform === 'darwin') {
    const { stdout } = await run('lsof', ['-i', 'TCP', '-sTCP:LISTEN', '-nP', '-Fn'], { timeout: 5000 });
    for (const line of stdout.split('\n')) {
      if (!line.startsWith('n')) continue;
      const match = line.match(/:(\d+)$/);
      if (match) ports.push(parseInt(match[1], 10));
    }
    return ports;
  }
  const { stdout } = await run('ss', ['-tlnp'], { timeout: 5000 });
  for (const line of stdout.split('\n')) {
    const match = line.match(/:(\d+)\s/);
    if (match) ports.push(parseInt(match[1], 10));
  }
  return ports;
}

/**
 * Get current listening TCP ports for the current user.
 * @param {{ports?: Iterable<number>, platform?: string, run?: Function, env?: object}} [options]
 * @returns {Promise<Set<number>>} Set of port numbers
 */
async function getListeningPorts({ ports = null, platform = process.platform, run, env } = {}) {
  try {
    if (!isWindows(platform)) return new Set(await candidatePorts(platform, run));
    if (!ports) return new Set();
    const seam = run ? { platform, run, env } : { platform, env };
    const found = new Set();
    for (const port of ports) {
      const pids = await listeningPids(Number(port), seam);
      if (pids.length > 0) found.add(Number(port));
    }
    return found;
  } catch {
    return new Set();
  }
}

/**
 * Detect new ports that appeared after a command ran.
 * @param {Set<number>} before - Ports before command
 * @param {Set<number>} after - Ports after command
 * @returns {number[]} New ports
 */
function diffPorts(before, after) {
  const newPorts = [];
  for (const port of after) {
    if (!before.has(port)) newPorts.push(port);
  }
  return newPorts.sort((a, b) => a - b);
}

/**
 * Check if a shell command looks like it might start a server.
 * @param {string} command
 * @returns {boolean}
 */
function isLikelyServerCommand(command) {
  const patterns = [
    /\b(dev|start|serve|server|preview|watch)\b/i,
    /\bnpm\s+run\s+(dev|start|serve|preview)\b/,
    /\byarn\s+(dev|start|serve|preview)\b/,
    /\bpnpm\s+(dev|start|serve|preview)\b/,
    /\bbun\s+run\s+(dev|start|serve|preview)\b/,
    /\bpython\s+.*manage\.py\s+runserver\b/,
    /\bflask\s+run\b/,
    /\buvicorn\b/,
    /\bgunicorn\b/,
    /\brails\s+s(erver)?\b/,
    /\bnode\s+.*server/i,
    /\bnpx\s+(vite|next|astro|remix)\b/,
    /\.listen\s*\(/,
    /&\s*$/,  // backgrounded command
  ];
  return patterns.some(p => p.test(command));
}

module.exports = { getListeningPorts, diffPorts, isLikelyServerCommand };
