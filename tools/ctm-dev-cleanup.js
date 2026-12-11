#!/usr/bin/env node
'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { orphanParentPids } = require('../packages/shared/orphan-parents'); // the orphan-parent reaper
const {
  CTM_PROCESS_NAME,
  MEMDA_PROCESS_NAME,
  legacyProcessTitle,
  processTitle,
} = require('../packages/ctm/lib/process-title');
// The SAME ownership predicate the
// server's _shutdownOrphanHost uses -- one truth for "is this record ours", never a second
// copy of the rule (a record found under <dir>/session-hosts/ is not evidence that the pid it
// names belongs to <dir>).
const { isOwnedHostRecord } = require('../packages/ctm/lib/host-registry');

const DEFAULT_MAX_AGE_MIN = 24 * 60;
const PROTECTED_PORTS = new Set([3456, 3457]);

// Scratch data dirs a dev/e2e instance creates under /tmp. The name's trailing
// token is the instance's CTM port for `*-dev-<port>` dirs (e.g.
// /tmp/memda-dev-4637 → port 4637); e2e/test dirs may be timestamped instead.
const TMP_ROOT = '/tmp';
const DEV_DIR_RE = /^(memda-dev|memda-staging|memda-e2e|ctm-dev|ctm-render-test|ctm-e2e|ctm-worktree)-(.+)$/;
// A dir younger than this is never removed — guards the brief window where a
// SIBLING dev instance has mkdir-ed its dir but not yet bound its port.
const DIR_MIN_AGE_SEC = 30;
const ACTIVE_MARKER = '.ctm-dev-active';
const ACTIVE_MARKER_MAX_AGE_SEC = 6 * 60 * 60;

function parseArgs(argv) {
  const opts = {
    kill: false,
    stale: false,
    maxAgeMin: DEFAULT_MAX_AGE_MIN,
    port: null,
    memdaPort: null,
    rmDirs: false,
    keepPort: null,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--kill') opts.kill = true;
    else if (arg === '--stale') opts.stale = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--rm-dirs') opts.rmDirs = true;
    else if (arg === '--keep-port') opts.keepPort = Number(argv[++i] || 0) || null;
    else if (arg === '--max-age-min') opts.maxAgeMin = Number(argv[++i] || DEFAULT_MAX_AGE_MIN);
    else if (arg === '--port') opts.port = Number(argv[++i] || 0) || null;
    else if (arg === '--memda-port') opts.memdaPort = Number(argv[++i] || 0) || null;
    else if (arg === '--help' || arg === '-h') opts.help = true;
  }
  return opts;
}

function parseElapsedToSeconds(value) {
  const text = String(value || '').trim();
  if (!text) return 0;
  const daySplit = text.split('-');
  let days = 0;
  let rest = text;
  if (daySplit.length === 2) {
    days = Number(daySplit[0]) || 0;
    rest = daySplit[1];
  }
  const parts = rest.split(':').map(n => Number(n) || 0);
  if (parts.length === 3) return days * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return days * 86400 + parts[0] * 60 + parts[1];
  return days * 86400 + (parts[0] || 0);
}

function findExecutable(candidates) {
  for (const file of candidates) {
    try {
      execFileSync(file, ['-v'], { stdio: 'ignore', timeout: 1000 });
      return file;
    } catch {}
  }
  return candidates[0];
}

function runText(file, args, timeout = 3000) {
  try {
    return execFileSync(file, args, { encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024 });
  } catch {
    return '';
  }
}

function listProcesses() {
  const output = runText('ps', ['-A', '-o', 'pid=,ppid=,etime=,pcpu=,command=']);
  const rows = [];
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^(\d+)\s+(\d+)\s+(\S+)\s+([0-9.]+)\s+(.+)$/);
    if (!match) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      etime: match[3],
      ageSeconds: parseElapsedToSeconds(match[3]),
      cpu: Number(match[4]) || 0,
      command: match[5].trim(),
    });
  }
  return rows;
}

function lsofBinary() {
  return findExecutable(['lsof', '/usr/sbin/lsof', '/usr/bin/lsof']);
}

function pidsListeningOnPort(port, lsof = lsofBinary()) {
  if (!port || PROTECTED_PORTS.has(Number(port))) return [];
  const output = runText(lsof, [`-tiTCP:${port}`, '-sTCP:LISTEN', '-nP']);
  // Filter to POSITIVE pids: an empty lsof result splits to [''] → Number('') → 0,
  // which would otherwise read as a phantom "live" pid (a dead port looking busy).
  return [...new Set(output.split(/\s+/).map(n => Number(n)).filter(n => Number.isInteger(n) && n > 0))];
}

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function processDetails(pid, lsof = lsofBinary()) {
  const output = runText(lsof, ['-Pan', '-p', String(pid)], 2000);
  const ports = [];
  const paths = [];
  for (const line of output.split(/\r?\n/)) {
    const portMatch = line.match(/TCP\s+\S+:(\d+)\s+\(LISTEN\)/);
    if (portMatch) ports.push(Number(portMatch[1]));
    const pathMatch = line.match(/\s(\/(?:private\/)?tmp\/(?:memda|ctm)-[^ ]+)/);
    if (pathMatch) paths.push(pathMatch[1]);
  }
  return { ports: [...new Set(ports)], paths: [...new Set(paths)] };
}

function isProtectedProcess(proc, details = {}) {
  if (/^(ctm|memda)-primary\b/.test(proc.command)) return true;
  if (proc.command === CTM_PROCESS_NAME || proc.command === MEMDA_PROCESS_NAME) return true;
  return (details.ports || []).some(port => PROTECTED_PORTS.has(Number(port)));
}

function titleKind(command) {
  const ctmName = CTM_PROCESS_NAME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const memdaName = MEMDA_PROCESS_NAME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (/^ctm-dev-\d+\b/.test(command)) return 'ctm-dev';
  if (new RegExp(`^${ctmName}\\s+dev-\\d+\\b`).test(command)) return 'ctm-dev';
  if (/^memda-dev-\d+\b/.test(command)) return 'memda-dev';
  if (new RegExp(`^${memdaName}\\s+dev-\\d+\\b`).test(command)) return 'memda-dev';
  if (/^ctm-(?:badge-test|render-test|e2e|test)(?:[-\w]*)?\b/.test(command)) return 'ctm-test';
  if (new RegExp(`^${ctmName}\\s+(?:badge-test|render-test|e2e|test)(?:[-\\w]*)?\\b`).test(command)) return 'ctm-test';
  if (/^memda-(?:staging|render-test|e2e|test)(?:[-\w]*)?\b/.test(command)) return 'memda-test';
  if (new RegExp(`^${memdaName}\\s+(?:staging|render-test|e2e|test)(?:[-\\w]*)?\\b`).test(command)) return 'memda-test';
  return null;
}

function commandMatchesExactPort(command, port, memdaPort) {
  if (PROTECTED_PORTS.has(Number(port)) || PROTECTED_PORTS.has(Number(memdaPort))) return false;
  if (port && (
    command === legacyProcessTitle('ctm', `dev-${port}`)
    || command === processTitle('ctm', `dev-${port}`)
    || command === legacyProcessTitle('memda', `dev-${port}`)
    || command === processTitle('memda', `dev-${port}`)
  )) return true;
  if (memdaPort && (
    command === legacyProcessTitle('memda', `dev-${Number(memdaPort) - 1}`)
    || command === processTitle('memda', `dev-${Number(memdaPort) - 1}`)
  )) return true;
  return false;
}

function tempBacked(details) {
  return (details.paths || []).some(p =>
    /\/(?:private\/)?tmp\/(?:memda-dev|memda-staging|memda-e2e|ctm-dev|ctm-worktree|ctm-render-test|ctm-e2e)(?:[-/]|$)/.test(p)
  );
}

// Scan /tmp for dev/e2e scratch dirs and decide which are safe to delete. A
// `*-dev-<port>` dir is removable when NO process is listening on its port (the
// instance is dead) and the port is neither protected (3456/3457) nor the current
// run's `keepPort` (+ its Memda/oauth neighbours). Timestamped (non-port) dirs
// fall back to the age guard. Dirs newer than DIR_MIN_AGE_SEC are always kept (a
// sibling instance may be mid-boot). Pure-ish: filesystem + lsof in, decision out.
function collectStaleDirs(opts = {}, deps = {}) {
  const root = deps.root || TMP_ROOT;
  const now = deps.now || Date.now();
  const isPortLive = deps.isPortLive || ((port) => pidsListeningOnPort(port).length > 0);
  const isPidLive = deps.isPidLive || processIsAlive;
  const keepPorts = new Set(PROTECTED_PORTS);
  if (opts.keepPort) { const p = Number(opts.keepPort); [p, p + 1, p + 2].forEach((x) => keepPorts.add(x)); }
  const maxAgeSeconds = Math.max(0, Number(opts.maxAgeMin || DEFAULT_MAX_AGE_MIN)) * 60;
  const remove = [];
  const kept = [];
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return { remove, kept }; }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const m = ent.name.match(DEV_DIR_RE);
    if (!m) continue;
    const dir = path.join(root, ent.name);
    let ageSec = Infinity;
    try { ageSec = (now - fs.statSync(dir).mtimeMs) / 1000; } catch { /* vanished */ continue; }
    if (ageSec < DIR_MIN_AGE_SEC) { kept.push({ dir, reason: `too new (${Math.round(ageSec)}s)` }); continue; }
    const markerFile = path.join(dir, ACTIVE_MARKER);
    try {
      const markerStat = fs.statSync(markerFile);
      const markerAgeSec = Math.max(0, (now - markerStat.mtimeMs) / 1000);
      const markerText = fs.readFileSync(markerFile, 'utf8');
      const pid = Number((markerText.match(/^pid=(\d+)$/m) || [])[1] || 0);
      if (isPidLive(pid)) {
        kept.push({ dir, reason: `active launcher marker pid ${pid}` });
        continue;
      }
      if (markerAgeSec < ACTIVE_MARKER_MAX_AGE_SEC) {
        kept.push({ dir, reason: `recent launcher marker (${Math.round(markerAgeSec)}s)` });
        continue;
      }
    } catch {
      // No marker, or an unreadable stale marker. Continue with port/age rules.
    }
    const portMatch = m[2].match(/^(\d{2,5})$/);
    if (portMatch) {
      const port = Number(portMatch[1]);
      if (keepPorts.has(port)) { kept.push({ dir, reason: `protected/keep port ${port}` }); continue; }
      if (isPortLive(port)) { kept.push({ dir, reason: `port ${port} live` }); continue; }
      remove.push({ dir, port, reason: `dead dev instance (port ${port} free)` });
    } else if (ageSec >= maxAgeSeconds) {
      remove.push({ dir, port: null, reason: `stale ${ent.name} (${Math.round(ageSec / 60)}m ≥ ${opts.maxAgeMin || DEFAULT_MAX_AGE_MIN}m)` });
    } else {
      kept.push({ dir, reason: `non-port dir below ${opts.maxAgeMin || DEFAULT_MAX_AGE_MIN}m` });
    }
  }
  return { remove, kept };
}

// Delete the dirs `collectStaleDirs` flagged — runs INSIDE this Node process
// (fs.rmSync), so it is NOT subject to the agent's per-tool-call sandbox `rm -rf`
// floor. Returns the items actually removed.
function removeDirs(remove) {
  const removed = [];
  for (const item of remove) {
    try { fs.rmSync(item.dir, { recursive: true, force: true }); removed.push(item); } catch { /* best-effort */ }
  }
  return removed;
}

function collectTargets(procs, opts, detailsByPid = new Map(), orphanParents = orphanParentPids()) {
  const maxAgeSeconds = Math.max(0, Number(opts.maxAgeMin || DEFAULT_MAX_AGE_MIN)) * 60;
  const exactPortPids = new Set([
    ...pidsListeningOnPort(opts.port).filter(pid => Number.isInteger(pid)),
    ...pidsListeningOnPort(opts.memdaPort).filter(pid => Number.isInteger(pid)),
  ]);

  const targets = [];
  const kept = [];

  for (const proc of procs) {
    const kind = titleKind(proc.command);
    const maybeExact = exactPortPids.has(proc.pid) || commandMatchesExactPort(proc.command, opts.port, opts.memdaPort);
    if (!kind && !maybeExact) continue;

    const details = detailsByPid.get(proc.pid) || processDetails(proc.pid);
    detailsByPid.set(proc.pid, details);

    if (isProtectedProcess(proc, details)) {
      kept.push({ ...proc, reason: 'protected primary CTM/Memda' });
      continue;
    }

    if (maybeExact) {
      targets.push({ ...proc, reason: 'matching requested dev port', details });
      continue;
    }

    if (!opts.stale) {
      kept.push({ ...proc, reason: `${kind} candidate; stale sweep disabled`, details });
      continue;
    }

    const oldEnough = proc.ageSeconds >= maxAgeSeconds;
    const orphaned = orphanParents.has(proc.ppid) && tempBacked(details);
    if (oldEnough || orphaned) {
      targets.push({
        ...proc,
        reason: oldEnough ? `stale ${kind} older than ${opts.maxAgeMin}m` : `orphaned temp-backed ${kind}`,
        details,
      });
    } else {
      kept.push({ ...proc, reason: `${kind} below stale threshold`, details });
    }
  }

  return { targets, kept };
}

// A dev CTM's session-host
// children (default pool, sometimes dedicated) fork detached with `unref()`
// so they OUTLIVE a dead/killed dev CTM process -- they show up in `ps`
// as a plain node invocation, not a `ctm-dev-<port>` title, and they listen on
// a unix socket, not a TCP port, so neither of this file's existing detectors
// (titleKind, pidsListeningOnPort) can find them. The registry each dev
// instance's dataDir owns (`<dir>/session-hosts/*.json`) is the only reliable
// discovery path -- read directly rather than pulling in
// packages/ctm/lib/host-registry.js (this file has no async/ESM
// ceremony today and no need to add it just to read a handful of JSON files).
function hostRegistryRecordsInDir(dir) {
  const registryDir = path.join(dir, 'session-hosts');
  let entries = [];
  try { entries = fs.readdirSync(registryDir); } catch { return []; }
  const records = [];
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    const file = path.join(registryDir, entry);
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && parsed.hostId) records.push({ ...parsed, _file: file });
    } catch { /* torn write or garbage -- skip, never surfaced as an error */ }
  }
  return records;
}

// Pure-ish: fs reads + an injectable liveness probe in, decision list out.
function collectLingeringHosts(dirs, deps = {}) {
  const isPidLive = deps.isPidLive || processIsAlive;
  const hosts = [];
  const seenFiles = new Set();
  for (const dir of dirs) {
    for (const record of hostRegistryRecordsInDir(dir)) {
      if (seenFiles.has(record._file)) continue;
      seenFiles.add(record._file);
      hosts.push({ ...record, dir, alive: isPidLive(record.pid) });
    }
  }
  return hosts;
}

// The registry is a JSON file this tool
// does not own -- a corrupt record, a stale record whose pid got reused by an
// unrelated process, or a hostile record must never let `process.kill` reach
// an arbitrary process. Verify the pid's OWN command line actually looks like
// one of the two session-host entrypoints before ever signaling it. execFileSync
// with an argv array (never a shell string) so nothing in the record/pid can
// be interpreted as shell syntax.
function commandLooksLikeSessionHost(pid, deps = {}) {
  const run = deps.execFileSync || execFileSync;
  let out;
  try {
    out = run('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 });
  } catch {
    return false; // pid not found, ps unavailable, etc. -- never treat as verified
  }
  return /session-host-process(\.js)?|session-host-pool-process(\.js)?/.test(String(out || ''));
}

// only ever unlink a socket path that resolves INSIDE the record's own
// `<dir>/session-hosts/` registry dir -- a record's `socketPath` field is
// otherwise just as untrusted as its `pid`, and an arbitrary/hostile path
// there must not let this tool delete a file elsewhere on disk.
function unlinkSocketIfWithinRegistry(host) {
  if (!host.socketPath) return;
  const registryDir = path.resolve(path.join(host.dir, 'session-hosts')) + path.sep;
  const resolvedSocket = path.resolve(host.socketPath);
  if (!(resolvedSocket + path.sep === registryDir || resolvedSocket.startsWith(registryDir))) {
    console.warn(`[ctm-dev-cleanup] refusing to unlink socketPath outside its registry dir: ${host.socketPath}`);
    return;
  }
  try { fs.unlinkSync(resolvedSocket); } catch { /* expected: already gone */ }
}

// SIGTERM -> bounded sleep-poll -> SIGKILL, same shape as killTargets below,
// then removes the registry record + (registry-scoped) socket file so a later
// boot's reconcile pass never dials a corpse. Only ever signals a pid whose
// OWN command line verifies as a session-host process AND whose record
// proves it belongs to the dir it was read from (same predicate and
// same reasoning as _shutdownOrphanHost: the command line proves what the
// process is -- every CTM instance on a box runs the same host script -- never
// whose it is, so a record copied/migrated into a dev dir must not let this
// tool signal the source instance's live host); a record that fails either
// check is logged and skipped for the kill, but its stale record/socket are
// still cleaned up (the record is not trustworthy either way).
function killLingeringHosts(hosts, deps = {}) {
  const isPidLive = deps.isPidLive || processIsAlive;
  const looksLikeSessionHost = deps.commandLooksLikeSessionHost || commandLooksLikeSessionHost;
  const owns = deps.isOwnedHostRecord || isOwnedHostRecord;
  const alive = hosts.filter((h) => h.alive);
  const verified = [];
  for (const host of alive) {
    if (!owns(host, host.dir)) {
      console.warn(`[ctm-dev-cleanup] hostId=${host.hostId} (pid=${host.pid}) record is not owned by ${host.dir} -- skipping kill, cleaning record only`);
    } else if (looksLikeSessionHost(host.pid)) {
      verified.push(host);
    } else {
      console.warn(`[ctm-dev-cleanup] pid ${host.pid} for hostId=${host.hostId} does not look like a session-host process -- skipping kill, cleaning stale record only`);
    }
  }
  const killed = [];
  for (const host of verified) {
    try { process.kill(host.pid, 'SIGTERM'); killed.push(host); } catch {}
  }
  // Sleep-poll, not a busy spin: this is a one-shot sync CLI, not the server's
  // event loop, so a real (bounded) sleep is fine and doesn't peg a core.
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline && killed.some((h) => isPidLive(h.pid))) {
    try { execFileSync('/bin/sleep', ['0.05']); } catch { /* expected: sleep itself never fails meaningfully here */ }
  }
  for (const host of killed) {
    if (isPidLive(host.pid)) { try { process.kill(host.pid, 'SIGKILL'); } catch {} }
  }
  // Clean up every host this run looked at (killed OR skipped-as-unverified) --
  // both cases leave a record this tool should not trust again.
  for (const host of [...killed, ...alive.filter((h) => !verified.includes(h))]) {
    try { fs.unlinkSync(host._file); } catch { /* expected: already gone */ }
    unlinkSocketIfWithinRegistry(host);
  }
  return killed;
}

function killTargets(targets) {
  const killedByPid = new Map();
  for (const proc of targets) {
    try {
      process.kill(proc.pid, 'SIGTERM');
      killedByPid.set(proc.pid, { ...proc, signal: 'SIGTERM' });
    } catch {}
  }
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    const alive = targets.filter(proc => {
      try { process.kill(proc.pid, 0); return true; } catch { return false; }
    });
    if (alive.length === 0) return [...killedByPid.values()];
  }
  for (const proc of targets) {
    try {
      process.kill(proc.pid, 0);
      process.kill(proc.pid, 'SIGKILL');
      const previous = killedByPid.get(proc.pid);
      killedByPid.set(proc.pid, { ...(previous || proc), signal: previous ? 'SIGTERM+SIGKILL' : 'SIGKILL' });
    } catch {}
  }
  return [...killedByPid.values()];
}

// Every dev/e2e scratch dir this run already knows about
// (stale-dir scan) plus the temp dirs `lsof` found open under whichever
// process(es) we are killing/targeting this run -- the union is "every
// dataDir this run has a reason to believe just went, or is about to go, dead".
function candidateHostScanDirs(processesOfInterest, staleDirs) {
  const dirs = new Set();
  for (const item of staleDirs) dirs.add(item.dir);
  for (const proc of processesOfInterest) {
    for (const p of (proc.details && proc.details.paths) || []) {
      dirs.add(path.dirname(p));
    }
  }
  return [...dirs];
}

function publicTypedFields(record, fields) {
  const output = {};
  if (!record || typeof record !== 'object' || Array.isArray(record)) return output;
  for (const [key, type] of Object.entries(fields)) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
    const value = record[key];
    if (type === 'number' ? Number.isFinite(value) : typeof value === type) output[key] = value;
  }
  return output;
}

function publicProcessRecord(processRecord) {
  const output = publicTypedFields(processRecord, {
    pid: 'number', ppid: 'number', cpu: 'number', etime: 'string',
    ageSeconds: 'number', reason: 'string', signal: 'string',
  });
  output.kind = typeof processRecord.command === 'string'
    ? titleKind(processRecord.command) || 'unknown'
    : 'unknown';
  if (Object.prototype.hasOwnProperty.call(processRecord, 'details')
    && processRecord.details && typeof processRecord.details === 'object' && !Array.isArray(processRecord.details)) {
    const details = {};
    if (Array.isArray(processRecord.details.ports)) {
      details.ports = processRecord.details.ports.filter((port) => Number.isFinite(port));
    }
    if (Array.isArray(processRecord.details.paths)) {
      details.paths = processRecord.details.paths.filter((pathValue) => typeof pathValue === 'string');
    }
    output.details = details;
  }
  return output;
}

function publicHostRecord(hostRecord) {
  return publicTypedFields(hostRecord, {
    pid: 'number', hostId: 'string', kind: 'string', dir: 'string', alive: 'boolean',
    socketPath: 'string', _file: 'string',
  });
}

function publicDirectoryRecords(dirs) {
  if (dirs == null) return dirs;
  const output = {};
  for (const group of ['remove', 'removed', 'kept']) {
    if (Object.prototype.hasOwnProperty.call(dirs, group)) {
      output[group] = dirs[group].map((record) => {
        return publicTypedFields(record, { dir: 'string', reason: 'string' });
      });
    }
  }
  return output;
}

function publicReportView(result) {
  const output = {
    targets: result.targets.map(publicProcessRecord),
    killed: result.killed.map(publicProcessRecord),
    kept: result.kept.map(publicProcessRecord),
    dirs: publicDirectoryRecords(result.dirs),
    hosts: result.hosts ? {
      found: result.hosts.found.map(publicHostRecord),
      killed: result.hosts.killed.map(publicHostRecord),
    } : result.hosts,
  };
  return output;
}

function formatReport(result, opts) {
  const report = publicReportView(result);
  if (opts.json) return JSON.stringify(report, null, 2);
  const action = opts.kill ? 'Cleaned' : 'Would clean';
  const lines = [`${action} ${report.killed.length || report.targets.length} CTM/Memda dev process(es); kept ${report.kept.length}.`];
  const visibleTargets = opts.kill ? report.killed : report.targets;
  if (visibleTargets.length > 0) {
    lines.push('');
    lines.push(opts.kill ? 'Killed:' : 'Targets:');
    for (const p of visibleTargets) {
      const ports = p.details && p.details.ports && p.details.ports.length ? ` ports=${p.details.ports.join(',')}` : '';
      lines.push(`  PID ${p.pid} ${p.kind} (${p.cpu}% CPU, age ${p.etime}) - ${p.reason}${ports}`);
    }
  }
  if (report.kept.length > 0) {
    lines.push('');
    lines.push('Kept:');
    for (const p of report.kept) {
      lines.push(`  PID ${p.pid} ${p.kind} (${p.cpu}% CPU, age ${p.etime}) - ${p.reason}`);
    }
  }
  if (report.dirs) {
    const dirAction = opts.kill ? 'Removed' : 'Would remove';
    const visibleDirs = opts.kill ? report.dirs.removed : report.dirs.remove;
    lines.push('');
    lines.push(`${dirAction} ${visibleDirs.length} dev scratch dir(s); kept ${report.dirs.kept.length}.`);
    for (const d of visibleDirs) lines.push(`  ${d.dir} - ${d.reason}`);
  }
  if (report.hosts && report.hosts.found.length > 0) {
    const hostAction = opts.kill ? 'Reaped' : 'Would reap';
    const visibleHosts = opts.kill ? report.hosts.killed : report.hosts.found.filter((h) => h.alive);
    lines.push('');
    lines.push(`${hostAction} ${visibleHosts.length} lingering session-host process(es).`);
    for (const h of visibleHosts) lines.push(`  PID ${h.pid} hostId=${h.hostId} kind=${h.kind || '?'} dir=${h.dir}`);
  }
  return lines.join('\n');
}

function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log([
      'Usage: node tools/ctm-dev-cleanup.js [--kill] [--stale] [--rm-dirs] [--keep-port N] [--max-age-min N] [--port N --memda-port N] [--json]',
      '',
      '  --rm-dirs     also remove dead /tmp/{memda,ctm}-dev-* scratch dirs (port has no live listener)',
      '  --keep-port N never remove the dir for this port (+ its Memda/oauth neighbours)',
      '',
      `Dry-runs by default (add --kill to act). Never targets ${CTM_PROCESS_NAME}/${MEMDA_PROCESS_NAME} or ports 3456/3457.`,
      '  (--kill also reaps any lingering pty-survival session-host process left behind',
      "   by a dev instance's stale/targeted dataDir.)",
    ].join('\n'));
    return 0;
  }
  const detailsByPid = new Map();
  const { targets, kept } = collectTargets(listProcesses(), opts, detailsByPid);
  const killed = opts.kill ? killTargets(targets) : [];
  const { remove: staleDirsRemove, kept: staleDirsKept } = collectStaleDirs(opts);
  let dirs = null;
  if (opts.rmDirs) {
    const removed = opts.kill ? removeDirs(staleDirsRemove) : [];
    dirs = { remove: staleDirsRemove, removed, kept: staleDirsKept };
  }
  // Scan every stale scratch dir plus every dir belonging
  // to a process we're actually killing/targeting this run for a lingering
  // session-host registry, and reap it under --kill.
  const hostScanDirs = candidateHostScanDirs(opts.kill ? killed : targets, staleDirsRemove);
  const foundHosts = collectLingeringHosts(hostScanDirs);
  const killedHosts = opts.kill ? killLingeringHosts(foundHosts) : [];
  const hosts = { found: foundHosts, killed: killedHosts };
  const result = { targets, killed, kept, dirs, hosts };
  console.log(formatReport(result, opts));
  return 0;
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = {
  collectTargets,
  collectStaleDirs,
  removeDirs,
  commandMatchesExactPort,
  formatReport,
  isProtectedProcess,
  killTargets,
  parseArgs,
  parseElapsedToSeconds,
  tempBacked,
  titleKind,
  hostRegistryRecordsInDir,
  collectLingeringHosts,
  killLingeringHosts,
  candidateHostScanDirs,
  commandLooksLikeSessionHost,
  isOwnedHostRecord,
  unlinkSocketIfWithinRegistry,
};
