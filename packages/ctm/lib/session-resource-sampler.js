'use strict';

const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('./process-launch');
const { promisify } = require('util');
const { boolFlag } = require('./env-flags');
const { hostIdentityAccessAllowed } = require('./host-identity-access');
const { PS_ARGS, parseCpuTimeMs, createCpuSampling } = require('./session-cpu-time');

const execFileAsync = promisify(execFile);

// Physical footprint is read with ONE batched, non-suspending `/usr/bin/footprint` spawn per
// sampleFootprints() call
// The `vmmap --summary` spawn it replaces task_suspend'ed each target and froze a
// live PTY echo 0.9-1.8 s; the 4-wide pool and the 5-min self TTL only rationed that harm.
const FOOTPRINT_BIN = '/usr/bin/footprint';
const FOOTPRINT_SAMPLE_TTL_MS = Math.max(0, Number(process.env.CTM_FOOTPRINT_SAMPLE_TTL_MS) || 15_000);

// Footprint sampling is folded into the periodic sweep every
// consumer reads from. Default ON: an env override can only opt OUT.
const FOOTPRINT_TRUTH = boolFlag('CTM_FOOTPRINT_TRUTH', true);

function parseProcessTable(text) {
  const rows = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    // `$`-anchored: pgid is optional, so an unanchored row "1 0 23856 0.1 54:22.81" mis-binds (pgid=23856, cpu=54).
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(?:(\d+)\s+)?(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)(?:\s+(\S+))?$/);
    if (!match) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: match[3] == null ? Number(match[1]) : Number(match[3]),
      rssKB: Number(match[4]),
      cpuPct: Number(match[5]),
      cpuTimeMs: parseCpuTimeMs(match[6]),
    });
  }
  return rows;
}

function rollupProcessGroup(rows, pgid) {
  pgid = Number(pgid);
  const group = (rows || []).filter(row => Number(row.pgid) === pgid).sort((a, b) => a.pid - b.pid);
  const rssKB = group.reduce((sum, row) => sum + (Number(row.rssKB) || 0), 0);
  const cpuPct = group.reduce((sum, row) => sum + (Number(row.cpuPct) || 0), 0);
  return {
    pgid,
    rssMB: Math.round((rssKB / 1024) * 100) / 100,
    cpuPct: Math.round(cpuPct * 100) / 100,
    procCount: group.length,
    pids: group.map(row => row.pid),
  };
}

// Agent/descendant attribution: split a session's process tree into
// the agent itself (the direct PTY child, `agentPid`) vs everything spawned beneath it
// — MCP servers, but also tool shells (`/bin/zsh -c ...`), `caffeinate`, and anything
// else the agent forks. This is an honest "everything below the agent" total, NOT an
// MCP-server-only count: name-matching to guess which descendants are MCP servers is
// guesswork this function deliberately does not do. Walks the full process table's
// parent/child edges rather than `rollupProcessGroup`'s pgid filter, because a
// descendant is not guaranteed to share the agent's process group. Additive: callers
// keep using rollupProcessRoots / rollupProcessGroup for the existing unsplit
// `procCount`/`rssMB` totals unchanged.
function splitAgentDescendantRows(rows, agentPid) {
  agentPid = Number(agentPid);
  const byParent = new Map();
  const byPid = new Map();
  for (const row of rows || []) {
    byPid.set(row.pid, row);
    const children = byParent.get(row.ppid) || [];
    children.push(row.pid);
    byParent.set(row.ppid, children);
  }
  const agentRow = byPid.get(agentPid);
  const agentRssMB = agentRow ? Math.round(((Number(agentRow.rssKB) || 0) / 1024) * 100) / 100 : 0;
  const pending = [...(byParent.get(agentPid) || [])];
  const seen = new Set();
  let descendantRssKB = 0, descendantCpuTimeMs = 0, descendantGroupLeaderCount = 0; // A descendant leading its own process group (a background shell's wrapper)
  while (pending.length) {
    const pid = pending.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    const row = byPid.get(pid);
    if (!row) continue;
    descendantRssKB += Number(row.rssKB) || 0; descendantCpuTimeMs += Number(row.cpuTimeMs) || 0; if (row.pgid === row.pid) descendantGroupLeaderCount += 1;
    pending.push(...(byParent.get(pid) || []));
  }
  return {
    agentProcCount: agentRow ? 1 : 0, agentRssMB,
    descendantProcCount: seen.size,
    // The pids the walk visited, agent
    // excluded. `parkSession` captures this set with ONE `ps` read BEFORE it signals the agent, so the
    // post-kill audit can name a survivor that leads its own process group (a Claude Code background
    // shell is a /bin/zsh group leader under the agent, and its own children inherit that other pgid —
    // invisible to a pgid-only rollup).
    descendantPids: [...seen],
    descendantGroupLeaderCount,
    descendantRssMB: Math.round((descendantRssKB / 1024) * 100) / 100, descendantCpuTimeMs, // Σ cpuTimeMs of every visited descendant
  };
}

// Parse `footprint --noCategories -j <file>` JSON: { unit: 'byte', 'bytes per unit', processes:
// [{ pid, footprint, ... }] } -> Map<pid, MB (2 dp)>. Dead pids are omitted by the tool; an
// unparseable document or non-byte unit yields an empty Map, which callers fold to null.
function parseFootprintJson(text) {
  let doc;
  try {
    doc = JSON.parse(String(text ?? ''));
  } catch {
    return new Map(); // not JSON at all (e.g. the empty stdout the tool leaves on a failed run)
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return new Map();
  if (doc.unit !== 'byte') return new Map();
  const bytesPerUnit = Number(doc['bytes per unit']) || 1;
  const results = new Map();
  for (const entry of Array.isArray(doc.processes) ? doc.processes : []) {
    if (!entry || typeof entry !== 'object') continue;
    // No coercion: a malformed entry must never look like a real 0-byte sample.
    if (!Number.isFinite(entry.pid) || !Number.isFinite(entry.footprint)) continue;
    results.set(entry.pid, Math.round((entry.footprint * bytesPerUnit) / 1048576 * 100) / 100);
  }
  return results;
}

// The CATEGORIZED `footprint -j` document (no `--noCategories`) --
// { unit, 'bytes per unit', processes: [{ pid, footprint, categories: { name: { dirty, swapped, ... } } }] }.
// The server's memory swing lives entirely in the "Malloc Large" category, which
// the --noCategories summary above cannot name. Pure; returns { totalMB, top: [{name,dirtyMB,swappedMB}] }
// for the FIRST process, null for unparseable input or a non-byte unit (same rules as parseFootprintJson).
function parseFootprintRegions(text) {
  let doc;
  try { doc = JSON.parse(String(text ?? '')); } catch { return null; } // not JSON at all (empty stdout on a failed run)
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
  if (doc.unit !== 'byte') return null;
  const bytesPerUnit = Number(doc['bytes per unit']) || 1;
  const proc = (Array.isArray(doc.processes) ? doc.processes : []).find(entry => entry && typeof entry === 'object');
  if (!proc) return null;
  const mb = (bytes) => Math.round((bytes / 1048576) * 10) / 10;
  const rows = Object.entries(proc.categories && typeof proc.categories === 'object' ? proc.categories : {})
    .map(([name, region]) => {
      const dirty = (Number(region?.dirty) || 0) * bytesPerUnit;
      const swapped = (Number(region?.swapped) || 0) * bytesPerUnit;
      return { name: String(name).slice(0, 40), dirtyMB: mb(dirty), swappedMB: mb(swapped), total: dirty + swapped };
    })
    .sort((a, b) => b.total - a.total);
  return {
    totalMB: Number.isFinite(proc.footprint) ? mb(proc.footprint * bytesPerUnit) : null,
    top: rows.slice(0, 6).map(({ name, dirtyMB, swappedMB }) => ({ name, dirtyMB, swappedMB })),
  };
}

// Cleanup never turns an already-decided sample (number or null) into a rejected sweep.
function removeTempFileQuietly(file) {
  return fs.promises.rm(file, { force: true }).then(() => true, () => false);
}

function rollupProcessRoots(rows, rootPids) {
  const byParent = new Map();
  const byPid = new Map();
  for (const row of rows || []) {
    byPid.set(row.pid, row);
    const children = byParent.get(row.ppid) || [];
    children.push(row.pid);
    byParent.set(row.ppid, children);
  }
  const pending = (rootPids || []).map(Number).filter(Boolean);
  const seen = new Set();
  let rssKB = 0;
  let cpuPct = 0;
  let cpuTimeMs = 0;
  while (pending.length) {
    const pid = pending.pop();
    if (seen.has(pid)) continue;
    const row = byPid.get(pid);
    if (!row) continue;
    seen.add(pid);
    rssKB += Number(row.rssKB) || 0;
    cpuPct += Number(row.cpuPct) || 0;
    cpuTimeMs += Number(row.cpuTimeMs) || 0;
    pending.push(...(byParent.get(pid) || []));
  }
  return {
    rssMB: Math.round((rssKB / 1024) * 100) / 100,
    cpuPct: Math.round(cpuPct * 100) / 100,
    cpuTimeMs,
    procCount: seen.size,
  };
}

function rollupProcessTree(rows, rootPid) {
  rootPid = Number(rootPid);
  const byParent = new Map();
  const byPid = new Map();
  for (const row of rows || []) {
    byPid.set(row.pid, row);
    const children = byParent.get(row.ppid) || [];
    children.push(row.pid);
    byParent.set(row.ppid, children);
  }
  if (!byPid.has(rootPid)) return { pid: rootPid, rssMB: 0, cpuPct: 0, procCount: 0 };
  const pending = [rootPid];
  const visited = new Set();
  let rssKB = 0;
  let cpuPct = 0;
  while (pending.length) {
    const pid = pending.pop();
    if (visited.has(pid)) continue;
    visited.add(pid);
    const row = byPid.get(pid);
    if (!row) continue;
    rssKB += row.rssKB || 0;
    cpuPct += row.cpuPct || 0;
    pending.push(...(byParent.get(pid) || []));
  }
  return { pid: rootPid, rssMB: Math.round((rssKB / 1024) * 100) / 100, cpuPct: Math.round(cpuPct * 100) / 100, procCount: visited.size };
}

function parseMemoryPressure(text) {
  const value = String(text || '').trim();
  // kern.memorystatus_vm_pressure_level exposes NOTE_MEMORYSTATUS_* flags,
  // not the kernel's internal pressure enum: normal=1, warn=2, critical=4.
  if (/^4$/.test(value) || /critical/i.test(value)) return 'critical';
  if (/^2$/.test(value) || /warn/i.test(value)) return 'warn';
  if (/^1$/.test(value) || /normal/i.test(value)) return 'normal';
  const free = value.match(/free percentage:\s*(\d+(?:\.\d+)?)%/i);
  if (free) {
    const pct = Number(free[1]);
    return pct < 10 ? 'critical' : (pct < 25 ? 'warn' : 'normal');
  }
  return 'unknown';
}

function hostMemoryFromVmStat(vmStat, swapUsage = '') {
  const pageSize = Number(String(vmStat).match(/page size of (\d+) bytes/i)?.[1] || 4096);
  const pages = {};
  for (const match of String(vmStat).matchAll(/Pages ([^:]+):\s*(\d+)\./g)) pages[match[1].trim().toLowerCase()] = Number(match[2]);
  const free = (pages.free || 0) + (pages.speculative || 0);
  // vm_stat includes overlapping diagnostic categories (purgeable, file-backed,
  // copy-on-write, and compressor counters). Sum only the mutually exclusive
  // resident buckets used by macOS's own memory accounting.
  const resident = (pages.active || 0)
    + (pages.inactive || 0)
    + (pages['wired down'] || 0)
    + (pages['occupied by compressor'] || 0)
    + free;
  const swap = String(swapUsage).match(/total\s*=\s*([\d.]+)M\s+used\s*=\s*([\d.]+)M/i);
  const swapTotalBytes = swap ? Math.round(Number(swap[1]) * 1024 * 1024) : 0;
  const swapUsedBytes = swap ? Math.round(Number(swap[2]) * 1024 * 1024) : 0;
  return {
    memoryUsedBytes: Math.max(0, resident - free) * pageSize,
    memoryTotalBytes: resident * pageSize,
    swapUsedBytes,
    swapTotalBytes,
    swapUsedFrac: swapTotalBytes > 0 ? Math.max(0, Math.min(1, swapUsedBytes / swapTotalBytes)) : 0,
    // Free + inactive pages split out
    // separately (inactive is folded into memoryUsedBytes above) so the warm-drain
    // budget can size itself off the cheap-to-reclaim pool (0.25 * (free + inactive)),
    // not off `used` which also holds active/wired/compressed pages.
    freeBytes: free * pageSize,
    inactiveBytes: (pages.inactive || 0) * pageSize,
    // htop's counts-as-used set (active + wired + compressor) as the headline, the inactive pool as
    // "available but not free", and `null` (never 0) when any of those lines is absent. ADDITIVE
    // ONLY: every field above keeps its exact value — lib/park-journal.js derives freeMB from
    // memoryUsedBytes and must stay comparable.
    memoryInUseBytes: ['active', 'wired down', 'occupied by compressor'].every(k => Number.isFinite(pages[k]))
      ? (pages.active + pages['wired down'] + pages['occupied by compressor']) * pageSize
      : null,
    memoryReclaimableBytes: Number.isFinite(pages.inactive) ? pages.inactive * pageSize : null,
  };
}

function parsePageouts(vmStat) {
  // vm_stat prints "Pages pageouts:  N." on older macOS and "Pageouts:  N." on Darwin 27.
  const match = String(vmStat || '').match(/^\s*(?:Pages )?pageouts:\s*([\d,]+)\./im);
  return match ? Number(match[1].replace(/,/g, '')) : null;
}

class SessionResourceSampler {
  constructor({
    intervalMs = 60_000,
    exec = execFileAsync,
    now = Date.now,
    platform = process.platform,
    env = process.env,
    resourceUsage = () => process.resourceUsage(),
    selfPid = process.pid,
  } = {}) {
    this.intervalMs = Math.max(0, Number(intervalMs) || 0);
    this.exec = exec;
    this.now = now;
    this.platform = platform;
    this.env = env;
    // Injectable so tests can simulate "this sampler IS the main process" without
    // depending on the real process.pid, and so a caller can tell it who "self" is when
    // the sampler runs somewhere other than the main server process.
    this.selfPid = Number(selfPid) || process.pid;
    this.lastSampleAt = 0;
    this.inFlight = null;
    this.warnedPressureFailure = false;
    this.lastPageouts = null;
    this.lastVmSampleAt = 0;
    this.lastSwapUsedBytes = 0;
    this.resourceUsage = resourceUsage;
    this.lastResourceUsage = null;
    this.lastResourceUsageAt = 0;
    this.pageoutSustainedSamples = 0;
    this.snapshot = { sampledAt: 0, pressure: 'unknown', host: {}, sessions: [], processTree: null, ctmFootprint: null };
    this._footprintCache = new Map(); // pid -> { mb, sampledAt } — see FOOTPRINT_SAMPLE_TTL_MS
    this._footprintInFlight = null;   // the one batched `footprint` spawn in flight, if any
  }

  due() { return this.intervalMs > 0 && this.now() - this.lastSampleAt >= this.intervalMs; }

  // `platformRoots`: [{ role, pid }] for non-session process roles the caller wants
  // footprint-sampled alongside every live session -- server.js passes the main process,
  // the pooled session-host, and the desktop index (lib/server-memory-sampler-runtime.js
  // serverProcessList() already enumerates exactly these three). Optional and additive: a
  // caller that never passes it (every existing call site/test) gets `platform: {}`.
  async sample(sessionRoots = [], platformRoots = []) {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this._sample(sessionRoots, platformRoots).finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  async _sample(sessionRoots, platformRoots = []) {
    const sampledAt = this.now();
    const fakePressureRaw = (this.env.CTM_DEV_INSTANCE === '1' || this.env.NODE_ENV === 'test')
      ? this.env.CTM_PRESSURE_FAKE
      : '';
    let fakeSignals = null;
    if (fakePressureRaw && String(fakePressureRaw).trim().startsWith('{')) {
      try { fakeSignals = JSON.parse(fakePressureRaw); } catch {}
    }
    const fakeResourceTable = (this.env.CTM_DEV_INSTANCE === '1' || this.env.NODE_ENV === 'test')
      && this.env.CTM_RESOURCE_SAMPLE_FAKE === '1';
    let rows = [];
    if (!fakeResourceTable) {
      const psCommand = this.platform === 'darwin' ? '/bin/ps' : 'ps';
      const { stdout } = await this.exec(psCommand, PS_ARGS, { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 });
      rows = parseProcessTable(stdout);
    }
    const processTree = rollupProcessTree(rows, process.pid);
    const sessions = sessionRoots.map(item => {
      const rootPids = Array.isArray(item.pids) ? item.pids : [item.pid];
      const agentPid = Number(item.pid || rootPids[0] || 0);
      return {
        id: item.id,
        pid: agentPid,
        ...rollupProcessRoots(rows, rootPids),
        cpuTimeMs: rollupProcessRoots(rows, Array.isArray(item.cpuPids) ? item.cpuPids : rootPids).cpuTimeMs, // Agent tree only, never the PTY host root
        ...splitAgentDescendantRows(rows, agentPid),
        sampledAt,
        // Backfilled below when footprint sampling runs; present-but-null so "not yet sampled" is never read as "0 bytes".
        footprintMB: null,
      };
    });
    // ONE deduped CTM footprint — the server pid, every session's resource
    // roots, and the platform roles (server.js passes serverProcessList()'s {role, pid} entries).
    // rollupProcessRoots de-dupes by pid, so a session root that is ALSO a server descendant counts
    // once, and a session tree not under the server pid still counts (the known undercount gap).
    const footprintRoots = [
      process.pid,
      ...sessionRoots.flatMap(s => (Array.isArray(s.pids) ? s.pids : [s.pid])),
      ...platformRoots.flatMap(p => (Array.isArray(p.pids) ? p.pids : [p.pid])),
    ].map(Number).filter(Boolean);
    const ctmFootprint = rollupProcessRoots(rows, footprintRoots);
    this._cpuDeltas(sessions, sampledAt);
    // Fold footprint sampling into the sweep, gated on
    // FOOTPRINT_TRUTH and skipped when the resource table is faked (no real host-process
    // calls in a replay). One batched footprint spawn serves session and role pids, and the
    // per-pid TTL cache is shared with on-demand callers (sampleFootprintMB).
    let platform = {};
    if (FOOTPRINT_TRUTH && this.platform === 'darwin' && !fakeResourceTable) {
      const roleEntries = [...platformRoots];
      const sessionPids = sessions.map(s => s.pid).filter(pid => Number.isInteger(pid) && pid > 0);
      const rolePids = roleEntries.map(r => Number(r.pid)).filter(pid => Number.isInteger(pid) && pid > 0);
      const footprintSnapshots = await this.sampleFootprintSnapshots({
        pids: [...sessionPids, ...rolePids],
        now: sampledAt,
      });
      for (const session of sessions) {
        const entry = footprintSnapshots.get(session.pid);
        session.footprintMB = entry ? entry.footprintMB : null;
      }
      for (const role of roleEntries) {
        const pid = Number(role.pid);
        const entry = footprintSnapshots.get(pid);
        const treeRoll = pid > 0 ? rollupProcessTree(rows, pid) : { rssMB: 0 };
        platform[String(role.role)] = {
          rssMB: treeRoll.rssMB,
          footprintMB: entry ? entry.footprintMB : null,
        };
      }
    }
    const fakePressure = fakeSignals ? String(fakeSignals.kernelLevel || 'normal') : fakePressureRaw;
    let pressure = fakePressure || 'normal';
    let pressureParseFailed = false;
    const loadAverage = os.loadavg();
    const coreCount = Math.max(1, os.cpus().length);
    let host = { loadAverage, loadPerCore: loadAverage.map(value => value / coreCount), coreCount };
    let vmStat = '';
    if (this.platform === 'darwin' && !fakePressure) {
      try {
        pressure = parseMemoryPressure((await this.exec('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], { timeout: 3_000 })).stdout);
      } catch { pressure = 'unknown'; }
      if (pressure === 'unknown') {
        try { pressure = parseMemoryPressure((await this.exec('/usr/bin/memory_pressure', ['-Q'], { timeout: 3_000 })).stdout); }
        catch { pressure = 'unknown'; }
      }
      if (pressure === 'unknown') {
        pressure = 'normal';
        pressureParseFailed = true;
      }
      let swap = '';
      try { vmStat = (await this.exec('/usr/bin/vm_stat', [], { timeout: 3_000 })).stdout; } catch {}
      try { swap = (await this.exec('/usr/sbin/sysctl', ['-n', 'vm.swapusage'], { timeout: 3_000 })).stdout; } catch {}
      if (vmStat) host = { ...host, ...hostMemoryFromVmStat(vmStat, swap) };
    }
    if (!['normal', 'warn', 'critical'].includes(pressure)) {
      pressure = 'normal';
      pressureParseFailed = true;
    }
    const pageouts = parsePageouts(vmStat);
    const elapsedSec = this.lastVmSampleAt > 0 ? Math.max(0.001, (sampledAt - this.lastVmSampleAt) / 1000) : 0;
    const pageoutRate = pageouts != null && this.lastPageouts != null && elapsedSec > 0
      ? Math.max(0, (pageouts - this.lastPageouts) / elapsedSec)
      : 0;
    this.pageoutSustainedSamples = pageoutRate > 0 ? this.pageoutSustainedSamples + 1 : 0;
    const swapUsedBytes = Number(host.swapUsedBytes) || 0;
    const swapTotalBytes = Number(host.swapTotalBytes) || 0;
    let usage = null;
    try { usage = this.resourceUsage(); } catch {}
    const resourceElapsedSec = this.lastResourceUsageAt > 0
      ? Math.max(0.001, (sampledAt - this.lastResourceUsageAt) / 1000)
      : 0;
    const majorFaultRate = usage && this.lastResourceUsage && resourceElapsedSec > 0
      ? Math.max(0, (Number(usage.majorPageFault) - Number(this.lastResourceUsage.majorPageFault)) / resourceElapsedSec)
      : 0;
    const involuntaryContextSwitchRate = usage && this.lastResourceUsage && resourceElapsedSec > 0
      ? Math.max(0, (Number(usage.involuntaryContextSwitches) - Number(this.lastResourceUsage.involuntaryContextSwitches)) / resourceElapsedSec)
      : 0;
    const signals = { ...(fakeSignals || {
      kernelLevel: pressure,
      swapPct: swapTotalBytes > 0 ? swapUsedBytes / swapTotalBytes : 0,
      swapSlope: this.lastVmSampleAt > 0 && elapsedSec > 0
        ? (swapUsedBytes - this.lastSwapUsedBytes) / elapsedSec
        : 0,
      // Whether the delta-derived (FLOW) signals above are meaningful yet. On the first sample
      // after a boot there is no previous VM sample, so swapSlope and pageoutRate are 0 because
      // they are UNKNOWN, not because the machine is calm. Consumers must not read that zero as
      // evidence of calm — see derivePressure in lib/session-lifecycle.js.
      flowObserved: this.lastVmSampleAt > 0 && elapsedSec > 0,
      // Fraction of RAM that is free or cheap to reclaim (free + inactive). A full swap only
      // constitutes pressure when there is no headroom HERE either — swap that filled during an
      // earlier episode never shrinks while the machine is up, so on its own it describes the
      // past, not the present. null when unknown so derivePressure can fail safe.
      memHeadroomFrac: Number(host.memoryTotalBytes) > 0
        ? Math.max(0, Math.min(1,
          ((Number(host.freeBytes) || 0) + (Number(host.inactiveBytes) || 0))
            / Number(host.memoryTotalBytes)))
        : null,
      pageoutRate,
      pageoutSustainedSamples: this.pageoutSustainedSamples,
    }), majorFaultRate, involuntaryContextSwitchRate };
    this.lastPageouts = pageouts;
    this.lastVmSampleAt = sampledAt;
    this.lastSwapUsedBytes = swapUsedBytes;
    this.lastResourceUsage = usage;
    this.lastResourceUsageAt = sampledAt;
    this.lastSampleAt = sampledAt;
    this.snapshot = { sampledAt, pressure, signals, pressureParseFailed, host, sessions, processTree, platform, ctmFootprint };
    return this.snapshot;
  }

  // One ps read, the agent's descendant pid
  // set, captured by parkSession BEFORE the signal so the post-kill audit can name survivors that lead
  // their own process group (a Claude Code background shell is a /bin/zsh group leader under the agent).
  async sampleDescendants(agentPid) {
    const psCommand = this.platform === 'darwin' ? '/bin/ps' : 'ps';
    const { stdout } = await this.exec(psCommand, PS_ARGS, { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 });
    const split = splitAgentDescendantRows(parseProcessTable(stdout), agentPid);
    return { agentPid: Number(agentPid), descendantPids: split.descendantPids, descendantGroupLeaderCount: split.descendantGroupLeaderCount };
  }

  // ONE whole-table read a caller
  // can share across every rollup in one sweep. Same command/args/limits as sampleProcessGroup's own
  // read, and the same maxBuffer: `ps -axo …` prints ~1.37 MB on this host, above Node's 1 MiB default.
  async sampleProcessTable() {
    const psCommand = this.platform === 'darwin' ? '/bin/ps' : 'ps';
    const { stdout } = await this.exec(psCommand, PS_ARGS, { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 });
    return parseProcessTable(stdout);
  }

  // The post-kill census. One ps read; the pgid rollup as before, plus every row whose pid is in
  // `descendantPidsBefore` (and not already in the group). Survivors are merged into pids/procCount/rssMB/cpuPct.
  // A call with no second argument (every pre-existing caller) behaves exactly as before.
  // `{ rows }` lets a sweep hand in the ONE table it already read (sampleProcessTable above) —
  // then this call execs nothing. The rollup/survivor logic below is shared verbatim by both paths,
  // so a caller that supplies rows cannot diverge from one that does not.
  async sampleProcessGroup(pgid, descendantPidsBefore = [], { rows = null } = {}) {
    const table = Array.isArray(rows) ? rows : await this.sampleProcessTable();
    const group = rollupProcessGroup(table, pgid);
    const before = new Set((descendantPidsBefore || []).map(Number));
    if (!before.size) return group;
    const have = new Set(group.pids);
    const survivors = table.filter(row => before.has(Number(row.pid)) && !have.has(row.pid)).sort((a, b) => a.pid - b.pid);
    if (!survivors.length) return group;
    const rssKB = survivors.reduce((sum, row) => sum + (Number(row.rssKB) || 0), 0);
    const cpuPct = survivors.reduce((sum, row) => sum + (Number(row.cpuPct) || 0), 0);
    return {
      ...group,
      rssMB: Math.round(((group.rssMB * 1024) + rssKB) / 1024 * 100) / 100,
      cpuPct: Math.round((group.cpuPct + cpuPct) * 100) / 100,
      procCount: group.procCount + survivors.length,
      pids: [...group.pids, ...survivors.map(row => row.pid)],
      survivorPids: survivors.map(row => row.pid),
    };
  }

  // Physical footprint, on demand from diagnostics routes; shares the
  // sweep's TTL cache and its single batched spawn (sampleFootprints below).
  async sampleFootprintMB(pid) {
    if (this.platform !== 'darwin' || !(Number(pid) > 0)) return null;
    const key = Number(pid);
    return (await this.sampleFootprints([key])).get(key) ?? null;
  }

  // ONE `footprint` spawn covers every requested pid whose cache entry expired. Never rejects:
  // exec failure, unreadable JSON, an omitted pid or the primary-only gate all yield null.
  async sampleFootprints(pids) {
    const list = Array.from(new Set((pids || []).map(Number).filter(pid => Number.isInteger(pid) && pid > 0)));
    const results = new Map();
    if (this.platform !== 'darwin') {
      for (const pid of list) results.set(pid, null);
      return results;
    }
    for (;;) {
      this._readFootprintCache(list, results);
      const expired = list.filter(pid => !results.has(pid));
      if (!expired.length) return results;
      // One batch in flight: a concurrent caller waits for it, then re-reads the cache.
      if (this._footprintInFlight) {
        await this._footprintInFlight;
        continue;
      }
      const batch = this._sampleFootprintBatch(expired);
      this._footprintInFlight = batch;
      try {
        for (const [pid, mb] of await batch) results.set(pid, mb);
      } finally {
        if (this._footprintInFlight === batch) this._footprintInFlight = null;
      }
    }
  }

  // One TTL for every pid, selfPid included: weighing the server no longer suspends it.
  _readFootprintCache(pids, results) {
    const nowMs = this.now();
    for (const pid of pids) {
      if (results.has(pid)) continue;
      const cached = this._footprintCache.get(pid);
      if (cached && (nowMs - cached.sampledAt) < FOOTPRINT_SAMPLE_TTL_MS) results.set(pid, cached.mb);
    }
  }

  // `-j /dev/stdout` yields no parseable JSON (observed), so the tool writes a temp file.
  async _sampleFootprintBatch(pids) {
    // Primary-only gate: a non-primary instance never inspects host processes with the real exec.
    const gated = this.exec === execFileAsync && !hostIdentityAccessAllowed({ env: this.env });
    let parsed = new Map();
    if (!gated) {
      const tmp = path.join(os.tmpdir(), `ctm-footprint-${process.pid}-${crypto.randomUUID()}.json`);
      try {
        await this.exec(FOOTPRINT_BIN, ['--noCategories', '-j', tmp, ...pids.map(String)], { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 });
        parsed = parseFootprintJson(await fs.promises.readFile(tmp, 'utf8'));
      } catch {
        // footprint missing/denied or temp file unreadable: null for the whole batch.
        parsed = new Map();
      } finally {
        await removeTempFileQuietly(tmp);
      }
    }
    const nowMs = this.now();
    const results = new Map();
    for (const pid of pids) results.set(pid, parsed.has(pid) ? parsed.get(pid) : null);
    for (const [pid, mb] of results) this._footprintCache.set(pid, { mb, sampledAt: nowMs });
    // Pids churn and this process runs for days: evict expired entries so the map stays bounded.
    for (const [cachedPid, entry] of this._footprintCache) {
      if ((nowMs - entry.sampledAt) >= FOOTPRINT_SAMPLE_TTL_MS) this._footprintCache.delete(cachedPid);
    }
    return results;
  }

  // ONE fresh categorized `/usr/bin/footprint -j <tmp> <pid>` for the MAIN pid, every call.
  // Deliberately NOT the TTL-cached sampleFootprints() path: a stale cache entry cannot name the region
  // that just grew. Same gate/tmp/limits/cleanup mechanics as _sampleFootprintBatch, minus the cache.
  // Never rejects: null on non-darwin, on the primary-only gate, or on any failure. Categorized
  // `footprint` does not suspend its target, unlike vmmap/sample/leaks.
  async sampleFootprintRegions(pid) {
    const key = Number(pid);
    if (this.platform !== 'darwin' || !(key > 0)) return null;
    if (this.exec === execFileAsync && !hostIdentityAccessAllowed({ env: this.env })) return null;
    const tmp = path.join(os.tmpdir(), `ctm-footprint-regions-${process.pid}-${crypto.randomUUID()}.json`);
    try {
      await this.exec(FOOTPRINT_BIN, ['-j', tmp, String(key)], { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 });
      return parseFootprintRegions(await fs.promises.readFile(tmp, 'utf8'));
    } catch {
      return null; // footprint missing/denied or temp file unreadable (null, never a throw)
    } finally {
      await removeTempFileQuietly(tmp);
    }
  }

  // Sweep counterpart to sampleFootprints() (same batch and TTL cache), resolving to
  // `{ footprintMB, sampledAt }` per pid so a consumer can tell how fresh an entry is.
  async sampleFootprintSnapshots({ pids, now } = {}) {
    const sampledMap = await this.sampleFootprints(pids);
    const sampledAt = typeof now === 'function' ? now() : (now ?? this.now());
    const results = new Map();
    for (const [pid, footprintMB] of sampledMap) results.set(pid, { footprintMB, sampledAt });
    return results;
  }
}

Object.assign(SessionResourceSampler.prototype, createCpuSampling({ parseProcessTable, rollupProcessRoots }));

module.exports = {
  SessionResourceSampler,
  FOOTPRINT_SAMPLE_TTL_MS,
  hostMemoryFromVmStat,
  parseFootprintJson,
  parseFootprintRegions,
  parseMemoryPressure,
  parsePageouts,
  parseProcessTable,
  rollupProcessGroup,
  rollupProcessRoots,
  rollupProcessTree,
  splitAgentDescendantRows,
};
