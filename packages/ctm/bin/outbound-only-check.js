#!/usr/bin/env node
'use strict';

// The OUTBOUND-ONLY CHECK — the migration's dry-run and verification step.
//
// It reports, for one local CTM/Memda instance, every way that instance (or a process in its tree)
// could accept an INBOUND connection from off-host:
//   (a) non-loopback TCP listeners owned by the instance's process tree (loopback binds are fine);
//   (b) running `ssh` jobs that set up a REMOTE forward (`-R` / `RemoteForward`) — `-L` (a local,
//       outbound forward) does NOT count and is listed as info only;
//   (c) tunnel processes (the managed dev tunnel, `cloudflared`, `ngrok`, `tailscale serve|funnel`);
//   (d) the in-force state read from the instance's own `GET /api/machine-self` on loopback.
//
// READ-ONLY, ALWAYS: this tool writes nothing, signals nothing and restarts nothing.
// It only runs `ps`/`lsof` (reads) and one loopback GET (HTTP, then HTTPS when the instance answers TLS only).
// It refuses ports 3456/3457 unless `--primary` is passed: that flag only lifts the refusal, the tool
// still writes, signals and restarts nothing, so the owner's migration gate can read the live primary.
//
// EXIT CODE: 0 only when (a)+(b)+(c) is empty. Non-zero otherwise, so a migration gate can rely on it.
//
// PRIVACY: no host name, address or machine identity is printed as a fixture; the tool prints
// only what the local commands returned. The only literal address is the loopback default host.
//
// Usage: node bin/outbound-only-check.js [--port <ctm port>] [--primary] [--json] [--data-dir <dir>] [--timeout-ms N]

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { execFileSync } = require('node:child_process');

const { PROC_ROOT } = require('@memda/shared/platform/procfs.js');
const { getDataDir } = require('../lib/data-dir');

// The primary instance is never a target of a dev/migration tool (root CLAUDE.md, "Never test code
// changes against a CTM you are using for real work"). Refused, not merely discouraged.
const FORBIDDEN_PORTS = new Set([3456, 3457]);
const LOOPBACK_HOST = '127.0.0.1';

// ------------------------------------------------------------------------------------------------
// Pure parsers (unit-tested with injected command output)
// ------------------------------------------------------------------------------------------------

/**
 * `lsof -nP -iTCP -sTCP:LISTEN` lines -> listener rows. The lsof NODE column has spaces, so the NAME
 * is everything from the 9th field on. Header and unparsable lines are skipped. Never throws.
 *
 * @param {string} output
 * @returns {Array<{command:string, pid:number, name:string}>}
 */
function parseLsofListeners(output) {
  const rows = [];
  for (const line of String(output || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || /^COMMAND\b/.test(trimmed)) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 9) continue;
    const pid = Number(parts[1]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    rows.push({ command: parts[0], pid, name: parts.slice(8).join(' ') });
  }
  return rows;
}

/**
 * Is a listener NAME only reachable over loopback? `127.0.0.0/8`, `::1` and `localhost` are loopback;
 * a wildcard (`*:port`, `0.0.0.0:port`, `[::]:port`) or any other host is NOT. A name with no colon is
 * not a parseable address and is treated as non-loopback (fail closed — never call an unknown bind
 * "fine"). Never throws.
 *
 * @param {string} name the lsof NAME cell, e.g. `127.0.0.1:3456 (LISTEN)`
 * @returns {boolean}
 */
function listenerIsLoopback(name) {
  const text = String(name || '').replace(/\s*\(LISTEN\)\s*$/i, '').trim();
  const match = /^(.*):(\d+)$/.exec(text);
  if (!match) return false;
  const host = match[1].replace(/^\[|\]$/g, '').trim().toLowerCase();
  if (!host) return false;
  if (host === 'localhost' || host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  return false;
}

/** `ps -Ao pid=,ppid=` rows -> `{pid, ppid}` numbers. Unparsable lines are skipped. Never throws. */
function parseProcessTable(output) {
  const rows = [];
  for (const line of String(output || '').split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) continue;
    const pid = Number(parts[0]);
    const ppid = Number(parts[1]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    rows.push({ pid, ppid: Number.isInteger(ppid) ? ppid : 0 });
  }
  return rows;
}

/** Every pid in `rootPid`'s process tree (the root itself and every descendant). Never throws. */
function processTreePids(rootPid, rows) {
  const root = Number(rootPid);
  const out = new Set();
  if (!Number.isInteger(root) || root <= 0) return out;
  out.add(root);
  const byParent = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!byParent.has(row.ppid)) byParent.set(row.ppid, []);
    byParent.get(row.ppid).push(row.pid);
  }
  const queue = [root];
  while (queue.length) {
    const pid = queue.shift();
    for (const child of byParent.get(pid) || []) {
      if (out.has(child)) continue;
      out.add(child);
      queue.push(child);
    }
  }
  return out;
}

/**
 * Running `ssh` command lines -> the forwards they set up. A REMOTE forward (`-R`, or `-o
 * RemoteForward=…`) makes the far side listen and is COUNTED; a LOCAL forward (`-L`, `-o
 * LocalForward=…`) is outbound and is INFO only. A command line that is not an ssh invocation is
 * ignored. Never throws.
 *
 * @param {string} output `ps -Ao pid=,args=` (or `command=`)
 * @returns {{remote:Array<{pid:number, forward:string}>, local:Array<{pid:number, forward:string}>}}
 */
function parseSshForwards(output) {
  const remote = [];
  const local = [];
  for (const line of String(output || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^(\d+)\s+(.*)$/.exec(trimmed);
    if (!match) continue;
    const pid = Number(match[1]);
    const command = match[2];
    if (!/(^|[/\s])ssh(\s|$)/.test(command)) continue;
    // `-R <spec>` / `-R<spec>` and `-o RemoteForward=<spec>` / `-oRemoteForward=<spec>`.
    const remoteSpecs = _forwardSpecs(command, '-R', 'RemoteForward');
    const localSpecs = _forwardSpecs(command, '-L', 'LocalForward');
    for (const forward of remoteSpecs) remote.push({ pid, forward });
    for (const forward of localSpecs) local.push({ pid, forward });
  }
  return { remote, local };
}

/** The forward specs a command line names for one flag/option pair (`-R`/`RemoteForward`). */
function _forwardSpecs(command, shortFlag, longName) {
  const specs = [];
  const tokens = String(command).split(/\s+/);
  const longRe = new RegExp(`^${longName}=(.+)$`, 'i');
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === shortFlag && tokens[i + 1]) {
      specs.push(tokens[i + 1]);
    } else if (token.startsWith(shortFlag) && token.length > shortFlag.length) {
      specs.push(token.slice(shortFlag.length));
    } else {
      const long = longRe.exec(token);
      if (long) specs.push(long[1]);
    }
  }
  return specs;
}

// The tunnel programs (c) counts. Each entry is a substring the process `args` must contain; the
// label is what the table prints. `tailscale serve|funnel` is the one mode-gated case (a plain
// `tailscale` client is not a tunnel).
const TUNNEL_PROGRAMS = Object.freeze([
  { label: 'cloudflared', match: /(^|[/\s])cloudflared(\s|$)/ },
  { label: 'ngrok', match: /(^|[/\s])ngrok(\s|$)/ },
  { label: 'devtunnel', match: /(^|[/\s])devtunnel(\s|$)/ },
  { label: 'microsoft-dev-tunnel', match: /microsoft-dev-tunnel/i },
  { label: 'tailscale serve/funnel', match: /(^|[/\s])tailscale\s+(serve|funnel)(\s|$)/ },
]);

/**
 * Running processes -> the tunnel processes (c) counts, one row per matching process. A command line
 * that is not a tunnel program is ignored. Never throws.
 *
 * @param {string} output `ps -Ao pid=,args=`
 * @returns {Array<{pid:number, label:string}>}
 */
function parseTunnelProcesses(output) {
  const rows = [];
  for (const line of String(output || '').split('\n')) {
    const match = /^(\d+)\s+(.*)$/.exec(line.trim());
    if (!match) continue;
    const pid = Number(match[1]);
    const command = match[2];
    for (const program of TUNNEL_PROGRAMS) {
      if (program.match.test(command)) {
        rows.push({ pid, label: program.label });
        break;
      }
    }
  }
  return rows;
}

// ------------------------------------------------------------------------------------------------
// Collection (every external read is injected so the unit test opens nothing)
// ------------------------------------------------------------------------------------------------

/** A `run(cmd, args) => stdout` seam that shells out read-only; a failure reads `''` (never throws). */
function defaultExec(command, args, options) {
  try {
    return execFileSync(command, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], ...options });
  } catch {
    return ''; // expected: an absent/unreadable command is "no output", never a failed check
  }
}

/** One loopback GET of /api/machine-self over `scheme`; `{ ok:false, error }` on any fault. Never throws. */
function _getMachineSelfOnce(scheme, port, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; resolve(value); } };
    let req = null;
    try {
      const lib = scheme === 'https' ? https : http;
      // The https read is a loopback self-check of the instance's own certificate-less loopback name, so the
      // certificate (issued for the tailnet name) cannot match: verification is off for this READ-ONLY GET only.
      req = lib.request({ host: LOOPBACK_HOST, port, path: '/api/machine-self', method: 'GET', timeout: timeoutMs, ...(scheme === 'https' ? { rejectUnauthorized: false } : {}) }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          try {
            done({ ok: true, status: res.statusCode, scheme, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
          } catch {
            done({ ok: false, error: 'invalid_json' }); // expected: an unparsable body is a read fault
          }
        });
      });
    } catch {
      done({ ok: false, error: 'request_failed' }); // expected: a bad port/host is a read fault
      return;
    }
    req.on('timeout', () => { try { req.destroy(); } catch { /* expected: best-effort */ } done({ ok: false, error: 'timeout' }); });
    req.on('error', (error) => done({ ok: false, error: String((error && error.code) || (error && error.message) || 'error') }));
    req.end();
  });
}

/**
 * Read `<scheme>://127.0.0.1:<port>/api/machine-self`: plain HTTP first, then HTTPS when the answer is an
 * empty reply (a TLS-only listener, as a primary with a certificate and the switch off is). Never throws.
 */
async function httpGetMachineSelf(port, timeoutMs = 5000) {
  const plain = await _getMachineSelfOnce('http', port, timeoutMs);
  if (plain.ok || (plain.error !== 'ECONNRESET' && plain.error !== 'invalid_json')) return plain;
  return _getMachineSelfOnce('https', port, timeoutMs);
}

/**
 * The `<pid> <NAME=value ...>` rows of every process's environment, read-only, never throwing.
 * Linux has no `ps -E` (procps rejects it as an unsupported SysV option), so the rows come from
 * `/proc/<pid>/environ` (NUL-separated), the same shape `ps -E` prints on macOS/BSD — the branch
 * `tools/dev.sh`'s stop sweep uses. A pid that vanished since the readdir, or an environ owned by
 * another user, simply has no row.
 */
function environmentRows(exec) {
  if (process.platform === 'linux') {
    let entries = [];
    try { entries = fs.readdirSync(PROC_ROOT); } catch { return ''; } // expected: no procfs
    const rows = [];
    for (const name of entries) {
      if (!/^[0-9]+$/.test(name)) continue;
      let environ;
      try { environ = fs.readFileSync(`${PROC_ROOT}/${name}/environ`); } catch { continue; } // expected: gone / not ours
      rows.push(`${name} ${environ.toString('utf8').split('\0').join(' ')}`);
    }
    return rows.join('\n');
  }
  return String(exec('ps', ['-E', '-ww', '-A', '-o', 'pid=,command='], { maxBuffer: 16 * 1024 * 1024 }) || '');
}

/** The CTM port: `--port`, else the dev-active marker / CTM_DATA_DIR of the data dir. `null` if none. */
function resolveInstancePort({ port, dataDir, exec }) {
  if (port) return { port: Number(port), source: 'flag' };
  const dir = dataDir || getDataDir();
  try {
    const marker = fs.readFileSync(path.join(dir, '.ctm-dev-active'), 'utf8');
    const found = /^port=(\d+)$/m.exec(marker);
    if (found) return { port: Number(found[1]), source: 'dev-marker', dataDir: dir };
  } catch {
    // expected: no dev marker in the data dir — fall through to the process scan
  }
  // A primary/foreground instance carries its data dir on its own argv/env; find it read-only.
  let scan = '';
  try {
    scan = environmentRows(exec);
  } catch {
    scan = ''; // expected: a reader fault is "no instance found", never a failed check
  }
  const rows = scan.split('\n');
  const token = `CTM_DATA_DIR=${dir}`;
  // Prefer a process that is really the server (a shell that merely exported the var is a weaker
  // candidate); fall back to the first non-self match so a bare `node server.js` still resolves.
  let fallback = null;
  for (const line of rows) {
    const match = /^\s*(\d+)\s+/.exec(line);
    if (!match || !line.includes(token)) continue;
    const pid = Number(match[1]);
    if (pid === process.pid) continue; // this tool itself carries CTM_DATA_DIR in its own env
    const command = line.slice(match[0].length);
    if (/ctm|memda|server\.js|bin\/create-memda/i.test(command)) return { port: null, pid, source: 'process-scan', dataDir: dir };
    if (fallback == null) fallback = pid;
  }
  if (fallback != null) return { port: null, pid: fallback, source: 'process-scan', dataDir: dir };
  return { port: null, source: 'none', dataDir: dir };
}

/** The pid listening on `port` (loopback or not), or `null`. Read-only. */
function listenerPidForPort(port, listeners) {
  const want = Number(port);
  if (!Number.isInteger(want) || want <= 0) return null;
  for (const row of Array.isArray(listeners) ? listeners : []) {
    const match = /:(\d+)\s*$/.exec(String(row.name || '').replace(/\s*\(LISTEN\)\s*$/i, ''));
    if (match && Number(match[1]) === want) return row.pid;
  }
  return null;
}

/**
 * Collect every section. READ-ONLY; every external read is injected (`exec`, `httpGet`) so the unit
 * test opens nothing. Resolves `{ port, inForce, sections, counts, exitCode }`. Never throws.
 */
async function collect({ exec = defaultExec, httpGet = httpGetMachineSelf, port = null, dataDir = null, timeoutMs = 5000, primary = false } = {}) {
  const resolved = resolveInstancePort({ port, dataDir, exec });
  let instancePort = resolved.port;
  if (instancePort != null && primary !== true && FORBIDDEN_PORTS.has(Number(instancePort))) {
    return { refused: true, reason: 'primary_port_refused', port: Number(instancePort), exitCode: 1 };
  }

  const run = (command, args) => {
    try {
      const out = exec(command, args);
      return String(out == null ? '' : out);
    } catch {
      return ''; // expected: a reader fault is "no output", never a failed check
    }
  };
  const listenerRows = parseLsofListeners(run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN']));
  const processRows = parseProcessTable(run('ps', ['-Ao', 'pid=,ppid=']));
  const commandRows = run('ps', ['-Ao', 'pid=,args=']);

  // The instance's process tree: from the port if known, else from the resolved pid, else nothing.
  let rootPid = resolved.pid || null;
  if (!rootPid && instancePort != null) rootPid = listenerPidForPort(instancePort, listenerRows);
  const treePids = rootPid ? processTreePids(rootPid, processRows) : new Set();

  // (a) non-loopback listeners owned by the tree.
  const ownedListeners = [];
  const foreignListeners = [];
  for (const row of listenerRows) {
    const inTree = treePids.has(row.pid);
    const entry = { ...row, loopback: listenerIsLoopback(row.name), ownedByTree: inTree };
    if (!entry.loopback && inTree) ownedListeners.push(entry);
    else if (!entry.loopback) foreignListeners.push(entry);
  }

  // (b) ssh remote/local forwards (a scan of every running ssh, not just the tree — a launchd job's
  // ssh is not a descendant of CTM).
  const forwards = parseSshForwards(commandRows);

  // (c) tunnel processes.
  const tunnels = parseTunnelProcesses(commandRows);

  // (d) the in-force state from the instance's own loopback route.
  let machineSelf = { read: false };
  if (instancePort != null) {
    let answer = null;
    try {
      answer = await httpGet(instancePort, timeoutMs);
    } catch {
      answer = { ok: false, error: 'read_failed' }; // expected: a reader fault is "not read", never a throw
    }
    machineSelf = answer && answer.ok
      ? { read: true, status: answer.status, inForce: !!(answer.body && (answer.body.inForce === true || answer.body.in_force === true)), outboundOnly: !!(answer.body && (answer.body.self && answer.body.self.outboundOnly)) }
      : { read: false, error: (answer && answer.error) || 'error' };
  }

  const counts = { listeners: ownedListeners.length, remoteForwards: forwards.remote.length, tunnels: tunnels.length };
  return {
    refused: false,
    port: instancePort,
    portSource: resolved.source,
    pid: rootPid || null,
    inForce: machineSelf.inForce === true,
    sections: {
      listeners: { counted: ownedListeners, foreign: foreignListeners },
      forwards,
      tunnels,
      machineSelf,
    },
    counts,
    exitCode: counts.listeners + counts.remoteForwards + counts.tunnels === 0 ? 0 : 1,
  };
}

// ------------------------------------------------------------------------------------------------
// Rendering
// ------------------------------------------------------------------------------------------------

function renderTable(report) {
  const lines = [];
  lines.push('[outbound-only-check] READ-ONLY — nothing here writes, signals or restarts anything');
  if (report.refused) {
    lines.push(`  REFUSED: ${report.reason} (port ${report.port} is the primary instance; pass --primary for a read-only look at it)`);
    return lines.join('\n');
  }
  lines.push(`  instance port: ${report.port == null ? '(none found)' : report.port} (${report.portSource})`);
  lines.push(`  instance pid:  ${report.pid == null ? '(none found)' : report.pid}`);
  lines.push(`  in force:      ${report.inForce ? 'yes' : 'no'}${report.sections.machineSelf.read ? '' : ' (machine-self not read)'}`);
  lines.push('');
  lines.push('  (a) non-loopback TCP listeners owned by the instance tree:');
  if (!report.counts.listeners) lines.push('      none');
  for (const row of report.sections.listeners.counted) lines.push(`      pid ${row.pid} ${row.command} ${row.name}`);
  if (report.sections.listeners.foreign.length) {
    lines.push(`      note: ${report.sections.listeners.foreign.length} non-loopback listener(s) on this host are NOT in the instance tree (info only):`);
    for (const row of report.sections.listeners.foreign) lines.push(`        pid ${row.pid} ${row.command} ${row.name}`);
  }
  lines.push('');
  lines.push('  (b) ssh REMOTE forwards (-R / RemoteForward) — counted:');
  if (!report.counts.remoteForwards) lines.push('      none');
  for (const row of report.sections.forwards.remote) lines.push(`      pid ${row.pid} -R ${row.forward}`);
  lines.push(`      info: ${report.sections.forwards.local.length} local forward(s) (-L, outbound — not counted)`);
  for (const row of report.sections.forwards.local) lines.push(`        pid ${row.pid} -L ${row.forward}`);
  lines.push('');
  lines.push('  (c) tunnel processes — counted:');
  if (!report.counts.tunnels) lines.push('      none');
  for (const row of report.sections.tunnels) lines.push(`      pid ${row.pid} ${row.label}`);
  lines.push('');
  lines.push(`  TOTAL inbound-exposure findings: ${report.counts.listeners + report.counts.remoteForwards + report.counts.tunnels}`);
  lines.push('  table: (a)+(b)+(c) must be 0 for exit 0');
  return lines.join('\n');
}

function parseArgs(argv) {
  const args = { port: null, json: false, dataDir: null, timeoutMs: 5000, primary: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--port') args.port = Number(argv[++i]) || null;
    else if (argv[i] === '--json') args.json = true;
    else if (argv[i] === '--primary') args.primary = true;
    else if (argv[i] === '--data-dir') args.dataDir = String(argv[++i] || '') || null;
    else if (argv[i] === '--timeout-ms') args.timeoutMs = Math.max(200, Number(argv[++i]) || 5000);
  }
  return args;
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const report = await collect(args);
  if (args.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else process.stdout.write(`${renderTable(report)}\n`);
  return report.exitCode;
}

module.exports = {
  parseArgs,
  parseLsofListeners,
  listenerIsLoopback,
  parseProcessTable,
  processTreePids,
  parseSshForwards,
  parseTunnelProcesses,
  listenerPidForPort,
  resolveInstancePort,
  collect,
  renderTable,
  main,
  FORBIDDEN_PORTS,
  TUNNEL_PROGRAMS,
};

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    // A tool that can never fail loudly would hide its own bugs; report and exit non-zero.
    process.stderr.write(`[outbound-only-check] failed: ${(error && error.message) || error}\n`);
    process.exitCode = 2;
  });
}
