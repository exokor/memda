'use strict';

// Shared host-load sampling used by the gate
// (tools/test-gate.sh run_phase / lib-test-gate-summary.sh) now, and by the
// capacity broker later. Entry points, all side-effect-free apart from
// reading /proc-equivalent OS state and shelling out to `ps`:
//   sampleIdleCores  -- two os.cpus() reads sampleMs apart -> idle cores (float).
//   foreignTestProcesses -- SYNC (execSync), count of live `node --test` /
//     playwright processes that are NOT part of the caller's own pid tree.
//     Blocks the event loop -- kept ONLY for the CLI below (a one-shot bash
//     helper process has no event loop to protect).
//   foreignTestProcessesAsync -- the same computation, but via
//     execFile (no shell, non-blocking) so a caller with a live event loop
//     (tools/test-process-launcher.js's per-attempt lease-grant path) never
//     stalls other in-flight attempts' I/O/timers/stall-detection on a `ps`
//     scan.
// None of these ever throw: sampleIdleCores resolves to 0 on a degenerate
// sample, both foreignTestProcesses* resolve/return { count: -1, error } on
// any failure -- callers (the gate, the launcher) must never fail a phase or
// an attempt over instrumentation.

const os = require('node:os');
const child_process = require('node:child_process');

function defaultSleep(ms) {
  // deadline-exempt: a fixed short (200-500ms) instrumentation sampling window,
  // never an armed deadline or a resume/activation/recovery wait -- callers
  // always inject `sleep` in tests, and production callers pass a bounded
  // literal, never a derived/propagated budget.
  return new Promise((resolve) => { setTimeout(resolve, ms); /* deadline-exempt: fixed instrumentation sampling window, not a recovery/resume deadline */ });
}

// sampleIdleCores: two os.cpus() reads `sampleMs` apart -> idle cores as a
// float (sum of per-cpu idle-tick delta / sum of per-cpu total-tick delta,
// times the number of cpus). E.g. 4 cpus all 50% idle over the sample window
// -> 2.0.
async function sampleIdleCores({ sampleMs = 500, cpus = os.cpus, sleep } = {}) {
  const doSleep = sleep || defaultSleep;
  let before;
  let after;
  try {
    before = cpus();
    await doSleep(sampleMs);
    after = cpus();
  } catch {
    return 0;
  }
  if (!Array.isArray(before) || !Array.isArray(after) || !before.length || !after.length) return 0;
  const n = Math.min(before.length, after.length);
  let idleDelta = 0;
  let totalDelta = 0;
  for (let i = 0; i < n; i += 1) {
    const t1 = before[i] && before[i].times;
    const t2 = after[i] && after[i].times;
    if (!t1 || !t2) continue;
    const total1 = (t1.user || 0) + (t1.nice || 0) + (t1.sys || 0) + (t1.idle || 0) + (t1.irq || 0);
    const total2 = (t2.user || 0) + (t2.nice || 0) + (t2.sys || 0) + (t2.idle || 0) + (t2.irq || 0);
    idleDelta += Math.max(0, (t2.idle || 0) - (t1.idle || 0));
    totalDelta += Math.max(0, total2 - total1);
  }
  if (totalDelta <= 0) return 0;
  return (idleDelta / totalDelta) * n;
}

// A test/playwright process: ' --test' appears after a `node` binary token,
// or the command line names the playwright runner directly.
function isTestCommand(command) {
  if (typeof command !== 'string' || !command) return false;
  if (/\bnode(?:\.exe)?\b.*\s--test(?:\s|$)/.test(command)) return true;
  if (command.includes('playwright/lib')) return true;
  if (command.includes('playwright test')) return true;
  return false;
}

// The shared ps table now carries pgid+time
// columns (`ps -axo pid,ppid,pgid,time,command`) -- ONE format, used by every
// caller in this module (foreignTestProcesses, foreignTestProcessesAsync,
// processGroupCpuSeconds below). No second ps invocation shape is added.
function parsePsTable(output) {
  const rows = [];
  const lines = String(output).split('\n');
  // First non-empty line is the `ps` header (PID PPID PGID TIME COMMAND); skip it.
  let sawHeader = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (!sawHeader) { sawHeader = true; continue; }
    const m = trimmed.match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    if (!m) continue;
    rows.push({
      pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), time: m[4], command: m[5],
    });
  }
  return rows;
}

// Robust `ps time` parser -- `[[dd-]hh:]mm:ss[.ff]`. Returns null
// (never throws) on anything unparseable, so a caller can skip a bad row rather
// than corrupt a sum with NaN.
function parseCpuTime(raw) {
  const str = String(raw == null ? '' : raw).trim();
  if (!str) return null;
  let days = 0;
  let rest = str;
  const dayMatch = str.match(/^(\d+)-(.+)$/);
  if (dayMatch) {
    days = Number(dayMatch[1]);
    rest = dayMatch[2];
  }
  const segments = rest.split(':');
  if (segments.length < 1 || segments.length > 3) return null;
  const values = segments.map((segment) => Number(segment));
  if (values.some((value) => !Number.isFinite(value))) return null;
  let seconds;
  if (values.length === 1) [seconds] = values;
  else if (values.length === 2) seconds = values[0] * 60 + values[1];
  else seconds = values[0] * 3600 + values[1] * 60 + values[2];
  return days * 86400 + seconds;
}

// Sums a process GROUP's cumulative CPU time (over every row
// sharing `pgid`) at the moment it's sampled -- the launcher calls this at the
// START of its kill path (before any signal), so it reads the CPU the group
// actually received before termination, not after. Never rejects: resolves -1
// on any transport/parse failure, matching foreignTestProcessesAsync's contract.
async function processGroupCpuSeconds(pgid, { execFile = child_process.execFile } = {}) {
  return new Promise((resolve) => {
    const target = Number(pgid);
    if (!Number.isFinite(target)) { resolve(-1); return; }
    let child;
    try {
      child = execFile('ps', ['-axo', 'pid,ppid,pgid,time,command'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
        if (error) { resolve(-1); return; }
        try {
          const rows = parsePsTable(stdout);
          let total = 0;
          for (const row of rows) {
            if (row.pgid !== target) continue;
            const seconds = parseCpuTime(row.time);
            if (seconds !== null) total += seconds;
          }
          resolve(total);
        } catch {
          resolve(-1);
        }
      });
    } catch {
      resolve(-1);
      return;
    }
    if (child && typeof child.on === 'function') {
      child.on('error', () => resolve(-1));
    }
  });
}

// Shared by both foreignTestProcesses variants: turn one `ps -axo
// pid,ppid,command` capture into { count, pids }, excluding `exclude`'s pid
// tree. Can throw (a malformed capture) -- both callers catch/reject-to-value.
function computeForeignFromPsOutput(out, exclude) {
  const rows = parsePsTable(out);
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const excludeSet = new Set(Array.from(exclude, Number));
  const memo = new Map();
  const isExcludedTree = (pid, depth) => {
    if (depth > 100) return false;
    if (memo.has(pid)) return memo.get(pid);
    let result = false;
    if (excludeSet.has(pid)) {
      result = true;
    } else {
      const row = byPid.get(pid);
      if (row && row.ppid && row.ppid !== pid && row.ppid !== 0 && row.ppid !== 1) {
        result = isExcludedTree(row.ppid, depth + 1);
      }
    }
    memo.set(pid, result);
    return result;
  };
  const pids = [];
  for (const row of rows) {
    if (!isTestCommand(row.command)) continue;
    if (isExcludedTree(row.pid, 0)) continue;
    pids.push(row.pid);
  }
  return { count: pids.length, pids };
}

// foreignTestProcesses: SYNC, count of live test-shaped processes, excluding
// the caller's own pid tree. `exclude` is the set of root pids to exclude
// (e.g. the gate's own $$); any pid whose ppid chain walks up into that set is
// excluded too. Never throws -- on any error, returns { count: -1, error }.
// Blocks the event loop (execSync) -- use foreignTestProcessesAsync from any
// caller that has a live event loop to protect.
function foreignTestProcesses({ execSync = child_process.execSync, exclude = new Set() } = {}) {
  try {
    const out = execSync('ps -axo pid,ppid,pgid,time,command', { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    return computeForeignFromPsOutput(out, exclude);
  } catch (error) {
    return { count: -1, error: (error && error.message) || String(error) };
  }
}

// foreignTestProcessesAsync: same computation as foreignTestProcesses, but
// via execFile (no shell, non-blocking child_process call) so it never stalls
// the caller's event loop while `ps` runs. Never rejects -- resolves
// { count: -1, error } on any failure, same contract as the sync variant.
function foreignTestProcessesAsync({ execFile = child_process.execFile, exclude = new Set() } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = execFile('ps', ['-axo', 'pid,ppid,pgid,time,command'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
        if (error) {
          resolve({ count: -1, error: (error && error.message) || String(error) });
          return;
        }
        try {
          resolve(computeForeignFromPsOutput(stdout, exclude));
        } catch (parseError) {
          resolve({ count: -1, error: (parseError && parseError.message) || String(parseError) });
        }
      });
    } catch (error) {
      resolve({ count: -1, error: (error && error.message) || String(error) });
      return;
    }
    // A test double may return a non-ChildProcess (e.g. undefined) -- only
    // wire the error listener when it looks real.
    if (child && typeof child.on === 'function') {
      child.on('error', (error) => resolve({ count: -1, error: (error && error.message) || String(error) }));
    }
  });
}

// Owned process-tree RSS is a sampled pressure proxy, not unique physical
// memory: shared pages may be counted in several processes. Worker threads are
// already included in their process and must not be counted again.
function resourceTreeFromPs(output, rootPid) {
  if (!Number.isSafeInteger(rootPid) || rootPid < 1) return { rssBytes: null, processCount: null, error: 'invalid root PID' };
  const rows = String(output).split('\n').map((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
    return match && { pid: Number(match[1]), ppid: Number(match[2]), rssBytes: Number(match[3]) * 1024 };
  }).filter(Boolean);
  if (!rows.some((row) => row.pid === rootPid)) return { rssBytes: null, processCount: null, error: 'root PID absent from sample' };
  const owned = new Set([rootPid]);
  let grew;
  do {
    grew = false;
    for (const row of rows) if (owned.has(row.ppid) && !owned.has(row.pid)) { owned.add(row.pid); grew = true; }
  } while (grew);
  const members = rows.filter((row) => owned.has(row.pid));
  return { rssBytes: members.reduce((sum, row) => sum + row.rssBytes, 0), processCount: members.length };
}

function sampleProcessTree(rootPid, { execFile = child_process.execFile } = {}) {
  return new Promise((resolve) => {
    try {
      execFile('ps', ['-axo', 'pid=,ppid=,rss='], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 5000 }, (error, stdout) => {
        if (error) resolve({ rssBytes: null, processCount: null, error: error.code || 'process sample unavailable' });
        else resolve(resourceTreeFromPs(stdout, rootPid));
      });
    } catch (error) {
      resolve({ rssBytes: null, processCount: null, error: error.code || 'process sample unavailable' });
    }
  });
}

function startProcessTreeSampler(rootPid, { sample = sampleProcessTree, intervalMs = 2000 } = {}) {
  const result = { rootPid, intervalMs, samples: 0, missingSamples: 0, peakRssBytes: null, peakProcesses: null,
    accounting: 'sampled sum of owned process RSS; shared pages may overlap; worker threads counted once' };
  let pending = null;
  const collect = () => {
    if (pending) return pending;
    pending = Promise.resolve().then(() => sample(rootPid)).then((row) => {
      if (row.rssBytes == null || row.processCount == null) { result.missingSamples += 1; return; }
      result.samples += 1;
      result.peakRssBytes = Math.max(result.peakRssBytes || 0, row.rssBytes);
      result.peakProcesses = Math.max(result.peakProcesses || 0, row.processCount);
    }).catch(() => { result.missingSamples += 1; }).finally(() => { pending = null; });
    return pending;
  };
  collect();
  // deadline-exempt: optional instrumentation cadence; never decides a verdict
  const timer = setInterval(collect, intervalMs); timer.unref?.();
  return {
    snapshot: () => ({ ...result }),
    async stop() { clearInterval(timer); await pending; return { ...result }; },
  };
}

// Cumulative-since-boot macOS pageouts; the gate samples at start and end and the
// summary prints the delta. Reuses the CTM sampler's parser. Never throws.
function samplePageouts({ platform = process.platform, exec = child_process.execFileSync } = {}) {
  if (platform !== 'darwin') return '?';
  try {
    const { parsePageouts } = require('../packages/ctm/lib/session-resource-sampler.js');
    const n = parsePageouts(exec('vm_stat', [], { encoding: 'utf8', timeout: 2000 }));
    return Number.isFinite(n) && n !== null ? String(n) : '?';
  } catch {
    return '?';
  }
}

async function main(argv) {
  let sampleMs = 500;
  let exclude = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--sample-ms') { sampleMs = Number(argv[i + 1]) || 500; i += 1; }
    else if (argv[i] === '--exclude') {
      exclude = new Set(String(argv[i + 1] || '').split(',').filter(Boolean).map(Number));
      i += 1;
    }
  }
  const cores = os.cpus().length;
  let idle = '?';
  try {
    idle = (await sampleIdleCores({ sampleMs })).toFixed(1);
  } catch {
    idle = '?';
  }
  let foreign = '?';
  try {
    const result = foreignTestProcesses({ exclude });
    foreign = result.count >= 0 ? String(result.count) : '?';
  } catch {
    foreign = '?';
  }
  const load1 = ((os.loadavg()[0]) || 0).toFixed(1);
  process.stdout.write(`cores=${cores} idle=${idle} foreign=${foreign} load1=${load1} pageouts=${samplePageouts()}\n`);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(() => {
    process.stdout.write('cores=? idle=? foreign=? load1=? pageouts=?\n');
  });
}

module.exports = {
  resourceTreeFromPs, sampleProcessTree, startProcessTreeSampler,
  samplePageouts, sampleIdleCores, foreignTestProcesses, foreignTestProcessesAsync, parseCpuTime, processGroupCpuSeconds,
};
