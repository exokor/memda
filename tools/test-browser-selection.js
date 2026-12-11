#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { spawnDetachedWithSignalForwarding, ChildProcessRegistry } = require('./test-process-launcher');
const { descendantState } = require('./test-process-registry');
const { GRACE_MS } = require('../packages/ctm/tests/rendering/helpers/run-watchdog');
const { defaultCacheDir, pruneRunDirs } = require('./test-result-cache');
const { HostSlotBroker, hostPortBlockDir, isAdmissionError, ADMISSION_EXIT_CODE, formatAdmissionFailure } = require('./test-slot-broker');
const { BROWSER_SHARD_CPU_SLOTS, BROWSER_SHARD_MEMORY_BYTES } = require('./with-test-slots');
const { resolveBrokerContext } = require('./test-broker-context');
const { DESCRIPTOR_ENV, decodeDescriptor, validateDescriptor, descriptorFromGrant, encodeDescriptor } = require('./test-slot-delegation');
const { rerunFailedFilesOnce, groupFailuresByFile } = require('./test-browser-selection-rerun');
const { parseBrowserInventory, escapePlaywrightFileRegex } = require('./browser-release-core');

const EXCLUDED_CASES = 'soak|perf:|state-sync-typing-latency\\.spec\\.js.*\\(cat\\)';
function countCases(report) {
  if (report?.errors?.length) throw new Error('browser discovery reported errors');
  if (!Array.isArray(report?.suites)) throw new Error('browser discovery returned no suite inventory');
  function visit(suite) {
    if (!suite || typeof suite !== 'object' || Array.isArray(suite) || (suite.specs !== undefined && !Array.isArray(suite.specs))
        || (suite.suites !== undefined && !Array.isArray(suite.suites))) throw new Error('invalid browser suite inventory');
    return (suite.specs || []).reduce((sum, spec) => {
      if (!spec || !Array.isArray(spec.tests) || !spec.tests.length) throw new Error('browser spec has no test inventory');
      return sum + spec.tests.length;
    }, 0) + (suite.suites || []).reduce((sum, nested) => sum + visit(nested), 0);
  }
  return report.suites.reduce((sum, suite) => sum + visit(suite), 0);
}

// Per-spec-file case counts from the same discovery JSON, keyed by the file path
// Playwright reports (relative to the config testDir). Same validation as countCases;
// returns null (not a throw) when any spec lacks a file attribution.
function countCasesByFile(report) {
  countCases(report);
  const byFile = new Map();
  function visit(suite, inheritedFile) {
    const file = suite.file || inheritedFile;
    for (const spec of suite.specs || []) {
      const key = spec.file || file;
      if (typeof key !== 'string') { attributable = false; continue; }
      byFile.set(key, (byFile.get(key) || 0) + spec.tests.length);
    }
    for (const nested of suite.suites || []) visit(nested, file);
  }
  let attributable = true;
  for (const suite of report.suites) visit(suite, undefined);
  return attributable ? byFile : null;
}

// Deterministic greedy balancing: heaviest file first (ties by name) into the
// currently lightest shard (ties by lowest index). Files are {file, cases}.
function partitionFiles(entries, shardCount) {
  const k = Math.max(1, Math.min(shardCount, entries.length));
  const shards = Array.from({ length: k }, () => ({ files: [], cases: 0 }));
  const ordered = [...entries].sort((a, b) => b.cases - a.cases || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  for (const entry of ordered) {
    let target = shards[0];
    for (const shard of shards) if (shard.cases < target.cases) target = shard;
    target.files.push(entry.file);
    target.cases += entry.cases;
  }
  return shards;
}

function resolveShardCount(fileCount, env = process.env) {
  const raw = env.CTM_BROWSER_SHARDS;
  const parsed = typeof raw === 'string' && /^[1-4]$/.test(raw.trim()) ? Number(raw.trim()) : null;
  return Math.max(1, Math.min(parsed ?? 3, fileCount));
}

const DEFAULT_SHARD_GLOBAL_TIMEOUT_MS = 20 * 60000;
// Operator value verbatim; otherwise sized from the shard's own case count
// (10 s/case = 2x the observed ~5 s mean, 2 min lifecycle slack, 20 min floor).
// Per-test 60 s timeouts and the run watchdog still bound a real wedge.
// Every spec file boots its own CTM + fake Memda (median 7.5 s, p95 10 s), so
// each file adds 8 s on top of the per-case term.
// The pre-booted spare pair (adopted by freshServerForFile) makes this term
// slack, not wrong: a cold spare still costs a boot, so the budget keeps it.
const PER_FILE_BOOT_MS = 8000;
function resolveShardBudgetMs(cases, env = process.env, files = 0) {
  const explicit = Number(env.CTM_RENDER_GLOBAL_TIMEOUT_MS);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  return Math.max(DEFAULT_SHARD_GLOBAL_TIMEOUT_MS, 120000 + cases * 10000 + files * PER_FILE_BOOT_MS);
}

// "Xh Ym" for a receipt age in milliseconds (negative or non-finite clamps to 0).
function formatReceiptAge(ms) {
  const minutes = Math.floor(Math.max(0, Number.isFinite(ms) ? ms : 0) / 60000);
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function errorMessage(error) {
  return error?.message || String(error);
}

function processFailure(error) {
  return {
    code: Number.isInteger(error?.code) ? error.code : (Number.isInteger(error?.status) ? error.status : null),
    signal: error?.signal || null,
    error: errorMessage(error),
  };
}

function recordArtifactFailure(manifest, phase, error) {
  (manifest.artifactFailures ||= []).push({ phase, error: errorMessage(error) });
}

function createArtifacts(projectRoot, artifactParent) {
  const project = fs.realpathSync(projectRoot);
  const scriptRoot = fs.realpathSync(path.join(__dirname, '..'));
  // Default parent is the durable cache (os.tmpdir() is reaped by the OS, which lost the
  // only record of a real gate failure); tests always pass an explicit artifactParent.
  let defaultParent;
  if (artifactParent === undefined) {
    defaultParent = path.join(defaultCacheDir(), 'runs', 'browser-selected');
    fs.mkdirSync(defaultParent, { recursive: true, mode: 0o700 });
  }
  const parent = fs.realpathSync(artifactParent === undefined ? defaultParent : artifactParent);
  if (!fs.statSync(parent).isDirectory()) throw new Error('selected browser artifact parent must be an existing directory');
  if (isInside(project, parent) || isInside(scriptRoot, parent)) throw new Error('selected browser artifact parent must be outside the tested project and script repository');
  const root = fs.mkdtempSync(path.join(parent, 'ctm-browser-selected-'));
  fs.chmodSync(root, 0o700);
  const output = path.join(root, 'playwright-output');
  fs.mkdirSync(output, { mode: 0o700 });
  fs.chmodSync(output, 0o700);
  return { root, parent, output, discovery: path.join(root, 'discovery.json'), manifest: path.join(root, 'manifest.json') };
}

function writePrivateJson(file, value) {
  fs.writeFileSync(file, typeof value === 'string' || Buffer.isBuffer(value) ? value : `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
}

function ensurePrivateOutput(output) {
  let stat;
  try {
    stat = fs.lstatSync(output);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    // This exact child-owned path can legitimately be removed by Playwright.
    // Recreate an empty private output directory; do not imply it contains traces.
    fs.mkdirSync(output, { mode: 0o700 });
    stat = fs.lstatSync(output);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('selected browser output is not an owned directory');
  fs.chmodSync(output, 0o700);
}

// Verdict for one finished shard process: 'pass' | 'inconclusive' | 'fail'.
// Inconclusive means Playwright reported a global timeout and no test failed.
function classifyShard(record, outputDir, expectedCases, { allowedProjects = ['full'], allowedRetries = [0] } = {}) {
  const supervised = record.timedOut || record.lifecycle === 'unproven' || ['signal', 'registry-error'].includes(record.terminationReason);
  let summary;
  try {
    summary = JSON.parse(fs.readFileSync(path.join(outputDir, 'run-summary.json'), 'utf8'));
  } catch (error) {
    return { verdict: 'inconclusive', reason: `${supervised ? 'parent supervision' : 'infrastructure'} and no readable run-summary.json (${errorMessage(error)})`, rerunSkipReason: supervised ? 'supervision' : 'no-summary' };
  }
  if (!summary || typeof summary !== 'object' || summary.schema !== 1 || !Array.isArray(summary.unquarantinedFailures) || !Array.isArray(summary.reporterErrors)) {
    return { verdict: 'inconclusive', reason: `${supervised ? 'parent supervision' : 'infrastructure'} and malformed run-summary.json`, rerunSkipReason: supervised ? 'supervision' : 'malformed-summary' };
  }
  const failed = summary.unquarantinedFailures;
  const kept = {
    runStatus: summary.runStatus,
    finalStatus: summary.finalStatus,
    observed: summary.observed,
    counts: summary.counts,
    quarantinedFailures: summary.quarantinedFailures,
    reporterErrors: summary.reporterErrors,
    unquarantinedFailures: failed.slice(0, 50),
    expectedCases: summary.expectedCases,
    observedCases: summary.observedCases,
  };
  const coverageErrors = [];
  const expected = new Map();
  for (const row of expectedCases || []) {
    if (!row || typeof row.id !== 'string' || !row.id || typeof row.file !== 'string' || !row.file
      || !allowedProjects.includes(row.project) || expected.has(row.id)) coverageErrors.push('invalid/duplicate expected case identity');
    else expected.set(row.id, row);
  }
  const observed = new Map();
  const counts = { passed: 0, failed: 0, timedOut: 0, interrupted: 0, skipped: 0 };
  if (!expected.size || expected.size !== expectedCases?.length) coverageErrors.push('missing/duplicate discovery identities');
  if (!Array.isArray(summary.observedCases)) coverageErrors.push('missing observed case identities');
  for (const row of Array.isArray(summary.observedCases) ? summary.observedCases : []) {
    const wanted = expected.get(row?.id);
    if (!wanted || row.file !== wanted.file || row.project !== wanted.project || typeof row.name !== 'string' || !row.name
        || !Object.hasOwn(counts, row.status) || !allowedRetries.includes(row.retry) || observed.has(row.id)) {
      coverageErrors.push('invalid/duplicate/foreign observed case'); continue;
    }
    observed.set(row.id, row); counts[row.status] += 1;
  }
  if (!Number.isSafeInteger(summary.observed) || summary.observed !== observed.size
      || Object.keys(counts).some(status => !Number.isSafeInteger(summary.counts?.[status]) || summary.counts[status] !== counts[status])) {
    coverageErrors.push('observed/count attribution mismatch');
  }
  const failureIds = new Set();
  for (const failure of failed) {
    const row = observed.get(failure?.id);
    if (!row || row.file !== failure.file || row.name !== failure.name || row.status !== failure.status
        || !['failed', 'timedOut'].includes(row.status) || failureIds.has(row.id)) coverageErrors.push('failure attribution mismatch');
    else failureIds.add(row.id);
  }
  if (!Number.isSafeInteger(summary.quarantinedFailures) || summary.quarantinedFailures < 0
      || counts.failed + counts.timedOut !== failed.length + summary.quarantinedFailures) coverageErrors.push('failure count mismatch');
  if (summary.expectedCases !== undefined) {
    const declared = new Set();
    if (!Array.isArray(summary.expectedCases)) coverageErrors.push('invalid reporter inventory');
    for (const row of Array.isArray(summary.expectedCases) ? summary.expectedCases : []) {
      if (!expected.has(row?.id) || row.file !== expected.get(row.id).file || row.project !== expected.get(row.id).project || declared.has(row.id)) coverageErrors.push('reporter/discovery inventory mismatch');
      declared.add(row?.id);
    }
    if (declared.size !== expected.size) coverageErrors.push('reporter/discovery inventory mismatch');
  }
  const complete = !coverageErrors.length && observed.size === expected.size && counts.interrupted === 0;
  const coverage = { complete, expected: expected.size, observed: observed.size, errors: coverageErrors };
  kept.coverage = coverage;
  const attributedFailures = !coverageErrors.length && failed.length > 0;
  if (supervised) {
    if (attributedFailures) return { verdict: 'fail', reason: `${failed.length} attributed failure(s) before parent supervision`, summary: kept, failures: failed, rerunnable: false, rerunSkipReason: 'supervision', coverage, failedByFile: groupFailuresByFile(failed) };
    return { verdict: 'inconclusive', reason: `parent supervision before qualified completion`, summary: kept, rerunSkipReason: 'supervision', coverage };
  }
  if (record.error || record.signal) return { verdict: attributedFailures ? 'fail' : 'inconclusive', reason: record.error ? `infrastructure: ${record.error}` : `infrastructure signal=${record.signal}`, summary: kept, failures: attributedFailures ? failed : [], rerunnable: false, rerunSkipReason: record.error ? 'error' : 'signal', coverage, ...(attributedFailures ? { failedByFile: groupFailuresByFile(failed) } : {}) };
  if (summary.runStatus === 'timedout' && !failed.length && !summary.reporterErrors.length && !coverageErrors.length) {
    return { verdict: 'inconclusive', summary: kept };
  }
  if (record.code === 0 && summary.finalStatus === 'passed' && ['passed', 'failed'].includes(summary.runStatus)
      && !failed.length && !summary.reporterErrors.length && complete) return { verdict: 'pass', summary: kept, coverage };
  // Only a shard whose red is test failures alone (no reporter errors) may be rerun.
  // A per-test timedOut is a test failure like any other; a budget hit (runStatus 'timedout') or an
  // interrupted case is not, and those already fail `runStatus` / `complete` below.
  const rerunConjuncts = [
    ['code', record.code === 1],
    ['runStatus', summary.runStatus === 'failed'],
    ['finalStatus', summary.finalStatus === 'failed'],
    ['no-failed-cases', failed.length > 0],
    ['reporterErrors', !summary.reporterErrors.length],
    ['coverage', complete],
  ];
  const rerunSkipReason = rerunConjuncts.find(([, holds]) => !holds)?.[0] ?? null;
  const rerunnable = rerunSkipReason === null;
  let reason;
  if (failed.length) {
    reason = `${failed.length} failed: ${failed.slice(0, 10).map((f) => `${f.file} :: ${f.name} [${f.status}]`).join('; ')}`;
  } else if (summary.reporterErrors.length) {
    reason = `exited code=${record.code}, runStatus=${summary.runStatus}, reporter errors: ${summary.reporterErrors.slice(0, 3).join('; ')}`;
  } else {
    reason = `exited code=${record.code}, runStatus=${summary.runStatus}`;
  }
  if (!complete) reason += `; incomplete coverage (${coverageErrors.join('; ') || `${observed.size}/${expected.size} observed, ${counts.interrupted} interrupted`})`;
  if (!attributedFailures) return { verdict: 'inconclusive', reason, summary: kept, rerunSkipReason: rerunSkipReason || 'unattributed', coverage };
  return { verdict: 'fail', reason, summary: kept, failures: failed, rerunnable, rerunSkipReason, coverage, failedByFile: groupFailuresByFile(failed) };
}

// Split the selected files into shards by discovered case count. Anything that
// cannot be attributed exactly falls back to the legacy single invocation.
function planShards(files, report, total, projectRoot) {
  const byFile = countCasesByFile(report);
  if (!byFile) return [{ files: [...files], cases: total }];
  const testRoot = path.join(projectRoot, 'tests', 'rendering');
  const entries = files.map((file) => {
    const rel = path.relative(testRoot, path.resolve(projectRoot, file)).split(path.sep).join('/');
    return { file, cases: byFile.get(rel) || 0 };
  });
  const attributed = entries.reduce((sum, e) => sum + e.cases, 0);
  const withCases = entries.filter((e) => e.cases > 0);
  if (attributed !== total || !withCases.length) return [{ files: [...files], cases: total }];
  return partitionFiles(withCases, resolveShardCount(withCases.length));
}

// ps `time` is [[dd-]hh:]mm:ss (seconds may carry a fraction on macOS) -> seconds, or null.
function parsePsCpuTime(text) {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(text);
  if (!match) return null;
  const [, days, hours, minutes, seconds] = match;
  return Number(days || 0) * 86400 + Number(hours || 0) * 3600 + Number(minutes) * 60 + Number(seconds);
}

// Pure parser for `ps -o rss=,time=` rows: sums RSS (KiB -> bytes) and CPU time. null when no row parses.
function parsePsFootprint(stdout) {
  let rssKib = 0; let cpuSeconds = 0; let rows = 0;
  for (const line of String(stdout || '').split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2 || !/^\d+$/.test(parts[0])) continue;
    const cpu = parsePsCpuTime(parts[1]);
    if (cpu === null) continue;
    rssKib += Number(parts[0]);
    cpuSeconds += cpu;
    rows += 1;
  }
  return rows ? { rssBytes: rssKib * 1024, cpuSeconds } : null;
}

// Pure parser for `ps -axo pid=,ppid=,rss=,time=` rows -> [{ pid, ppid, rssKib, cpuSeconds }].
function parsePsTree(stdout) {
  const rows = [];
  for (const line of String(stdout || '').split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4 || !/^\d+$/.test(parts[0]) || !/^\d+$/.test(parts[1]) || !/^\d+$/.test(parts[2])) continue;
    const cpuSeconds = parsePsCpuTime(parts[3]);
    if (cpuSeconds === null) continue;
    rows.push({ pid: Number(parts[0]), ppid: Number(parts[1]), rssKib: Number(parts[2]), cpuSeconds });
  }
  return rows;
}

// Sums the process tree rooted at rootPid (the runner, its Playwright workers, and the detached dev server / fake
// Memda / PTY children that have their own pgid). null when the root is not in the table.
function footprintForTree(rows, rootPid) {
  const byPid = new Map(); const children = new Map();
  for (const row of rows) {
    byPid.set(row.pid, row);
    if (!children.has(row.ppid)) children.set(row.ppid, []);
    children.get(row.ppid).push(row.pid);
  }
  if (!byPid.has(rootPid)) return null;
  const seen = new Set(); const stack = [rootPid];
  let rssKib = 0; let cpuSeconds = 0;
  while (stack.length) {
    const pid = stack.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    const row = byPid.get(pid);
    if (row) { rssKib += row.rssKib; cpuSeconds += row.cpuSeconds; }
    for (const child of children.get(pid) || []) stack.push(child);
  }
  return { rssBytes: rssKib * 1024, cpuSeconds, processes: seen.size };
}

function defaultFootprintSample(rootPid) {
  if (!Number.isInteger(rootPid) || rootPid <= 1) return null;
  try {
    return footprintForTree(parsePsTree(execFileSync('ps', ['-axo', 'pid=,ppid=,rss=,time='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024 })), rootPid);
  } catch {
    /* expected: ps absent or the tree already gone -- a missing sample is reported as unavailable, never a failure */
    return null;
  }
}

const FOOTPRINT_SAMPLE_INTERVAL_MS = 10000;
// Samples a shard's process tree (rooted at the child pid) while it runs. Measurement only: never throws, never affects the verdict.
function createFootprintSampler(sampleFootprint) {
  let timer = null;
  const state = { peakRssBytes: 0, cpuSecondsLowerBound: null, processes: 0, samples: 0, sampledAt: null };
  const take = (pid) => {
    let sample = null;
    try { sample = sampleFootprint(pid); } catch { /* expected: measurement must not affect the run */ }
    if (!sample || !Number.isFinite(sample.rssBytes)) return;
    state.peakRssBytes = Math.max(state.peakRssBytes, sample.rssBytes);
    // max over samples of the group's summed CPU time -- a lower bound of the total (exited members drop out of later sums)
    if (Number.isFinite(sample.cpuSeconds)) state.cpuSecondsLowerBound = Math.max(state.cpuSecondsLowerBound ?? 0, sample.cpuSeconds);
    if (Number.isFinite(sample.processes)) state.processes = Math.max(state.processes, sample.processes);
    state.samples += 1;
    state.sampledAt = new Date().toISOString();
  };
  return {
    take,
    onSpawn(child) {
      const pid = child?.pid;
      take(pid);
      timer = setInterval(() => take(pid), FOOTPRINT_SAMPLE_INTERVAL_MS);
      timer.unref();
    },
    stop() { if (timer) clearInterval(timer); timer = null; },
    result() {
      return state.samples ? {
        peakRssBytes: state.peakRssBytes, cpuSecondsLowerBound: state.cpuSecondsLowerBound, processes: state.processes, samples: state.samples, sampledAt: state.sampledAt,
      } : null;
    },
  };
}

// The inherited host reservation, or null when ABSENT (then the run is one
// serial shard). A supplied authority that cannot be decoded or validated is NOT
// absence: its own error propagates, so an unusable inheritance is never silently
// downgraded to a serial or physical-root fallback.
function resolveInheritedReservation(reservation) {
  // Absence is exactly null, undefined or the empty string (an unset variable). Any
  // other supplied value -- including the falsy scalars false/0/NaN -- is an
  // authority, so it is decoded and validated by the shared layer and its refusal
  // propagates instead of degrading into a serial or physical-root fallback.
  if (reservation === null || reservation === undefined || reservation === '') return null;
  const descriptor = typeof reservation === 'string' ? decodeDescriptor(reservation) : reservation;
  const validated = validateDescriptor(descriptor);
  const { cpuSlots, memoryBytes } = descriptor.reservationCoverage || {};
  if (!Number.isSafeInteger(cpuSlots) || !Number.isSafeInteger(memoryBytes)) throw new Error('reservation carries no resource coverage');
  return { descriptor, processRegistries: validated.processRegistries, resource: { cpuSlots, memoryBytes } };
}

// Extra shards are separate broker admissions under the gate's tenant; never the exclusive token.
function defaultShardAdmission(projectRoot, processRegistry) {
  const context = resolveBrokerContext({ cwd: projectRoot, env: process.env, owner: { pid: process.pid, ppid: process.ppid } });
  const owner = { pid: process.pid, ppid: process.ppid, worktree: projectRoot, phase: 'ctm-render-selected', tenantId: context.tenantId, runId: context.runId, processRegistry };
  const broker = new HostSlotBroker({ dir: context.brokerDir, portBlockDir: hostPortBlockDir(), owner });
  return async ({ phase, resource, signal }) => {
    const grant = await broker.acquire({ phase, resource, signal });
    try {
      const records = grant.records?.length ? grant.records : (grant.slots || []).flatMap(slot => slot.records || []);
      const stampedOwner = records[0]?.record;
      if (!stampedOwner) throw new Error('admitted broker grant has no stamped owner record');
      const descriptorGrant = grant.records?.length ? { slots: [grant], resource: grant.resource, exclusive: grant.exclusive } : grant;
      grant.childDescriptor = encodeDescriptor(descriptorFromGrant({ dir: context.brokerDir, grant: descriptorGrant, owner: stampedOwner }));
    } catch (error) {
      try { grant.release?.(); } catch { /* descriptor failure remains primary */ }
      throw error;
    }
    return grant;
  };
}

// Per-spec coverage map, RECORDED and PRINTED only. Nothing selects by it: this function
// is the sole reader of coverage/map.json's inputs, and a follow-up design decides after >= 5 pushes of
// evidence. Joins server coverage dirs to specs through the client file's { spec, urls } by fileSeq.
function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* expected: unreadable coverage file is skipped */ return null; }
}
function coverageServerFiles(dir, repoRoot) {
  const out = new Set();
  let names;
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { /* expected: no server coverage for this file */ return out; }
  for (const name of names) {
    const data = readJsonSafe(path.join(dir, name));
    for (const entry of Array.isArray(data?.result) ? data.result : []) {
      if (typeof entry?.url !== 'string' || !entry.url.startsWith('file://')) continue;
      let abs;
      try { abs = require('node:url').fileURLToPath(entry.url); } catch { /* expected: malformed file URL */ continue; }
      if (!isInside(repoRoot, abs)) continue;
      const repoRel = path.relative(repoRoot, abs).split(path.sep).join('/');
      if (repoRel.split('/').includes('node_modules')) continue;
      out.add(repoRel);
    }
  }
  return out;
}
function coverageClientFiles(urls, publicRoot, repoRoot) {
  const out = new Set();
  for (const raw of Array.isArray(urls) ? urls : []) {
    let url;
    try { url = new URL(raw); } catch { /* expected: not an absolute URL */ continue; }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
    let pathname;
    try { pathname = decodeURIComponent(url.pathname); } catch { /* expected: undecodable path */ continue; }
    if (pathname.endsWith('/')) pathname += 'index.html';
    const abs = path.resolve(publicRoot, `.${pathname}`);
    if (!isInside(publicRoot, abs) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    out.add(path.relative(repoRoot, abs).split(path.sep).join('/'));
  }
  return out;
}
// Specs that actually ran a case (not skipped), from every shard/rerun run-summary.json.
function executedSpecs(outputRoot) {
  const executed = new Set();
  const dirs = [];
  try {
    for (const name of fs.readdirSync(outputRoot)) if (/^shard-\d+$|^rerun$/.test(name)) dirs.push(path.join(outputRoot, name));
  } catch { /* expected: unreadable output dir */ }
  for (const dir of dirs) {
    const cases = readJsonSafe(path.join(dir, 'run-summary.json'))?.observedCases;
    if (!Array.isArray(cases)) continue;
    for (const c of cases) if (c && typeof c.file === 'string' && c.file && c.status !== 'skipped') executed.add(c.file);
  }
  return executed;
}
// The repository root a coverage key is relative to: the CTM package directory this tree carries
// (./lib-repo-layout.js -- the directory differs between the tools tree and the OSS export) removed from
// the end of `projectRoot`. `dirname(projectRoot)` is one level too little in the export, where the
// package sits two directories deep and every key in map.json came out relative to `packages/` -- a
// path no change list and no gate phase ever names. A `projectRoot` the layout cannot place (a
// fixture tree with no manifest and no bin directory) keeps that one-level answer, which is what such
// a caller builds its own expectations against.
function repositoryRoot(projectRoot) {
  const dir = require('./lib-repo-layout.js').projectDirs().ctm;
  const suffix = dir ? `/${dir}` : '';
  if (suffix && projectRoot.endsWith(suffix)) return projectRoot.slice(0, -suffix.length);
  return path.dirname(projectRoot);
}
function writeCoverageMap({ outputRoot, projectRoot, planPath = null, write = (text) => process.stdout.write(text) }) {
  const repoRoot = fs.realpathSync(repositoryRoot(projectRoot));
  const publicRoot = path.join(fs.realpathSync(projectRoot), 'public');
  const roots = [outputRoot];
  try {
    for (const name of fs.readdirSync(outputRoot)) if (/^shard-\d+$|^rerun$/.test(name)) roots.push(path.join(outputRoot, name));
  } catch { /* expected: unreadable output dir */ }
  const specs = {};
  let sawCoverage = false;
  for (const root of roots) {
    const clientDir = path.join(root, 'coverage', 'client');
    let names;
    try { names = fs.readdirSync(clientDir).filter((n) => /^f-\d+\.json$/.test(n)); } catch { /* expected: this shard recorded no coverage */ continue; }
    sawCoverage = true;
    for (const name of names) {
      const client = readJsonSafe(path.join(clientDir, name));
      if (typeof client?.spec !== 'string' || !client.spec) continue;
      const seq = name.slice(2, -5);
      const files = specs[client.spec] ? new Set(specs[client.spec]) : new Set();
      for (const f of coverageServerFiles(path.join(root, 'coverage', 'server', `f-${seq}`), repoRoot)) files.add(f);
      for (const f of coverageClientFiles(client.urls, publicRoot, repoRoot)) files.add(f);
      specs[client.spec] = [...files].sort();
    }
  }
  if (!sawCoverage) return null;
  const mapFile = path.join(outputRoot, 'coverage', 'map.json');
  fs.mkdirSync(path.dirname(mapFile), { recursive: true });
  fs.writeFileSync(mapFile, JSON.stringify({ version: 1, specs }));
  const changed = new Set();
  if (planPath) {
    for (const row of readJsonSafe(planPath)?.changes || []) for (const f of [row?.to, row?.from]) if (typeof f === 'string' && f) changed.add(f);
  }
  const mapped = Object.keys(specs).length;
  const reached = Object.values(specs).filter((files) => files.some((f) => changed.has(f))).length;
  const executed = executedSpecs(outputRoot);
  const clientPrefix = 'packages/ctm/public/';
  let complete = 0;
  for (const spec of executed) {
    const files = specs[spec] || [];
    if (files.some((f) => f.startsWith(clientPrefix)) && files.some((f) => !f.startsWith(clientPrefix))) complete += 1;
  }
  write(`[browser-selection] coverage: ${mapped} specs mapped; this change would have reached ${reached}; complete ${complete}/${executed.size} executed\n`);
  return { mapped, reached, complete, executed: executed.size, mapFile };
}

async function runSelectedBrowser(files, {
  projectRoot = process.cwd(), artifactParent, discover = execFileSync, execute = spawnDetachedWithSignalForwarding, sampleFootprint = defaultFootprintSample,
  reservation = process.env[DESCRIPTOR_ENV], acquire = null,
  planPath = null,
  readPlanContext,
} = {}) {
  if (!files.length) throw new Error('browser selection requires file paths');
  projectRoot = fs.realpathSync(projectRoot);
  const testRoot = fs.realpathSync(path.join(projectRoot, 'tests', 'rendering'));
  files = [...new Set(files.map(file => {
    const absolute = path.resolve(projectRoot, file);
    const resolved = fs.realpathSync(absolute);
    if (!isInside(testRoot, absolute) || !isInside(testRoot, resolved) || !resolved.endsWith('.spec.js')
        || !fs.statSync(resolved).isFile()) throw new Error(`invalid selected browser file: ${file}`);
    return path.relative(projectRoot, resolved).split(path.sep).join('/');
  }))];
  const metadataPath = require.resolve('playwright/package.json', { paths: [projectRoot] });
  const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
  const binary = typeof metadata.bin === 'string' ? metadata.bin : metadata.bin?.playwright;
  if (typeof binary !== 'string') throw new Error('installed Playwright has no declared CLI');
  const packageDir = path.dirname(metadataPath);
  const cli = path.resolve(packageDir, binary);
  if (!cli.startsWith(packageDir + path.sep)) throw new Error('Playwright CLI escapes its installed package');
  const selectors = selected => selected.map(file => escapePlaywrightFileRegex(path.resolve(projectRoot, file)));
  const args = [cli, 'test', '--project=full', '--config', 'tests/rendering/playwright.config.js',
    '--grep-invert', EXCLUDED_CASES, '--retries=0', ...selectors(files)];
  const artifacts = createArtifacts(projectRoot, artifactParent);
  const inheritedReservation = resolveInheritedReservation(reservation);
  const lifecycleRegistry = new ChildProcessRegistry({ registryPath: path.join(artifacts.root, 'children.json'), parentRegistries: inheritedReservation?.processRegistries || [] });
  try {
  process.stdout.write(`[browser-selection] artifacts: ${artifacts.root}\n`);
  const childEnv = { ...process.env, CTM_RENDER_OUTPUT_DIR: artifacts.output };
  const manifest = {
    schema: 1,
    kind: 'selected-browser-diagnostics',
    evidenceScope: 'discovery-and-process-only',
    selectedFiles: [...files],
    filters: { project: 'full', grepInvert: EXCLUDED_CASES, retries: 0 },
    artifacts: { discovery: artifacts.discovery, playwrightOutput: artifacts.output, processRegistry: lifecycleRegistry.ownershipDescriptor() },
    state: 'allocated',
    discoveredCount: null,
    planPath,
  };
  let resultCode = 1;
  let primaryError;
  const secondaryErrors = [];
  // Discovery uses exactly the execution filters. Empty after subtracting known
  // curated/opt-in cases is legitimate; missing files or malformed discovery fail.
  try {
    manifest.phase = 'discovery-invocation';
    const raw = discover(process.execPath, [...args, '--list', '--reporter=json', '--pass-with-no-tests'], {
      cwd: projectRoot, env: childEnv, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 60000, killSignal: 'SIGKILL',
    });
    manifest.phase = 'discovery-artifact';
    writePrivateJson(artifacts.discovery, raw);
    manifest.phase = 'discovery-parse';
    const report = JSON.parse(raw);
    if (!Array.isArray(report?.errors)) throw new Error('browser discovery errors must be an array');
    if (report?.config?.rootDir !== testRoot) throw new Error('browser discovery root does not match actual test root');
    const count = countCases(report);
    const inventory = count ? parseBrowserInventory(report, { testRoot: path.join(projectRoot, 'tests', 'rendering') }).cases
      .map(row => ({ ...row, file: `tests/rendering/${row.file}` })) : [];
    if (inventory.length !== count || inventory.some(row => !files.includes(row.file))) throw new Error('browser discovery attribution mismatch');
    manifest.discoveredCount = count;
    manifest.state = 'discovered';
    if (!count) {
      manifest.state = 'empty-discovery';
      process.stdout.write('[browser-selection] no additional cases after curated and opt-in exclusions\n');
      resultCode = 0;
    } else {
      process.stdout.write(`[browser-selection] ${count} additional cases across ${files.length} selected files\n`);
      manifest.phase = 'execution';
      let plan = planShards(files, report, count, projectRoot);
      // Concurrency exists only under an inherited, valid host reservation.
      const inherited = inheritedReservation;
      if (inherited) {
        manifest.admission = { planned: plan.length, concurrent: 1, reservation: 'inherited', resource: inherited.resource, refused: [] };
      } else {
        plan = [{ files: [...files], cases: count }];
        manifest.admission = { planned: 1, concurrent: 1, reservation: 'none: no inherited reservation', resource: null, refused: [] };
      }
      manifest.shards = [];
      const thrown = [];
      const admissionFailures = [];
      const outcomes = [];
      const runnerCleanupFailures = [];
      const queue = plan.map((shard, index) => ({ shard, index }));
      let activeShards = 0; let peakShards = 0;
      const runShard = async ({ shard, index }, runner, lease, admissionWaitMs, registry = lifecycleRegistry, childDescriptor = null) => {
        const label = `shard ${index + 1}/${plan.length}`;
        const shardOutput = plan.length === 1 ? artifacts.output : path.join(artifacts.output, `shard-${index + 1}`);
        if (plan.length > 1) fs.mkdirSync(shardOutput, { mode: 0o700 });
        // K=1 is the legacy invocation: the config's own default (or the operator's value) applies.
        const budgetMs = plan.length === 1 ? resolveShardBudgetMs(0) : resolveShardBudgetMs(shard.cases, process.env, shard.files.length);
        const shardArgs = plan.length === 1 ? args : [...args.slice(0, args.length - files.length), ...selectors(shard.files)];
        const env = { ...(plan.length === 1 ? childEnv : {
          ...childEnv,
          CTM_RENDER_RUN_ID: `${process.pid}-sel-${index + 1}`,
          CTM_RENDER_OUTPUT_DIR: shardOutput,
          CTM_RENDER_GLOBAL_TIMEOUT_MS: String(budgetMs),
        }), ...(childDescriptor ? { [DESCRIPTOR_ENV]: childDescriptor } : {}) };
        const record = { budgetMs, index: index + 1, files: [...shard.files], cases: shard.cases, code: null, signal: null, error: null, seconds: null, lease, runner, admissionWaitMs, footprint: null };
        manifest.shards.push(record);
        const sampler = createFootprintSampler(sampleFootprint);
        process.stdout.write(`[browser-selection] ${label} start: ${shard.cases} cases, ${shard.files.length} files, budget ${Math.round(budgetMs / 1000)}s (cases=${shard.cases} files=${shard.files.length} budget=${Math.round(budgetMs / 1000)}s)\n`);
        const started = Date.now();
        let result;
        activeShards += 1; peakShards = Math.max(peakShards, activeShards);
        try { result = await execute(process.execPath, shardArgs, { cwd: projectRoot, env, onSpawn: (child) => sampler.onSpawn(child), timeoutMs: budgetMs + GRACE_MS, registry, registryEntry: { id: `selected-shard-${index + 1}`, role: 'browser-selected-shard', command: process.execPath, args: shardArgs } }); }
        catch (error) { result = { error, code: null, signal: null }; thrown[index] = error; }
        finally { activeShards -= 1; sampler.stop(); }
        record.footprint = sampler.result();
        record.seconds = Math.round((Date.now() - started) / 100) / 10;
        record.code = Number.isInteger(result?.code) ? result.code : null;
        record.signal = result?.signal || null;
        record.error = result?.error ? errorMessage(result.error) : null;
        record.timedOut = !!result?.timedOut; record.lifecycle = result?.lifecycle || null; record.terminationReason = result?.terminationReason || null;
        process.stdout.write(`[browser-selection] ${label} finish: code=${record.code} signal=${record.signal} in ${record.seconds}s\n`);
        process.stdout.write(record.footprint
          ? `[browser-selection] ${label} footprint: peak rss ${Math.round(record.footprint.peakRssBytes / 1048576)} MiB, cpu ≥ ${Math.round((record.footprint.cpuSecondsLowerBound || 0) * 10) / 10}s, ${record.footprint.processes || 0} procs over ${record.footprint.samples} samples\n`
          : `[browser-selection] ${label} footprint: unavailable\n`);
        // The verdict comes from the reporter's run-summary.json (Playwright's own
        // runStatus + per-test final statuses), never from elapsed time: a run can hit the
        // global timeout AND contain genuine failures. A missing summary fails closed.
        const classified = classifyShard(record, env.CTM_RENDER_OUTPUT_DIR, inventory.filter(row => shard.files.includes(row.file)));
        record.verdict = classified.verdict;
        if (classified.summary) record.summary = classified.summary;
        outcomes[index] = { label, record, outputDir: env.CTM_RENDER_OUTPUT_DIR, ...classified }; // the rerun verdict reads pair-health.json from here
      };
      // Shards form a FIFO queue; a runner is a held lease (the inherited one, or an admitted one)
      // that drains it. An infrastructure failure stops new shards from starting; running ones finish.
      const ranOn = new Set();
      let halted = false;
      const queueAbort = new AbortController();
      const takeNext = () => {
        if (halted || !queue.length) return null;
        const next = queue.shift();
        if (!queue.length) queueAbort.abort();
        return next;
      };
      const drain = async (runner, admissionWaitMs, registry = lifecycleRegistry, childDescriptor = null) => {
        let first = true;
        for (let next = takeNext(); next; next = takeNext()) {
          ranOn.add(runner);
          const lease = runner === 1 ? (first ? 'inherited' : 'serial') : 'admitted';
          first = false;
          await runShard(next, runner, lease, runner === 1 ? null : admissionWaitMs, registry, childDescriptor);
        }
      };
      const admit = async (runner, acquireFn, runnerRegistry) => {
        const requested = Date.now();
        let granted;
        try {
          granted = await acquireFn({ phase: `ctm-render-selected shard ${runner}`, resource: { cpuSlots: BROWSER_SHARD_CPU_SLOTS, memoryBytes: BROWSER_SHARD_MEMORY_BYTES }, signal: queueAbort.signal, processRegistry: runnerRegistry.ownershipDescriptor() });
        } catch (error) {
          if (error?.name === 'AbortError') return;
          if (error?.code === 'TEST_RESOURCE_ADMISSION_TIMEOUT') {
            manifest.admission.refused.push({ runner, code: error.code, details: error.details ?? null });
            process.stdout.write(`[browser-selection] shard ${runner}/${plan.length} admission: refused (${error.code}: ${error.details?.lastWhy ?? errorMessage(error)}) — runs serially\n`);
            return;
          }
          halted = true;
          admissionFailures.push(error);
          return;
        }
        const waitMs = Date.now() - requested;
        try {
          if (!queue.length || halted) return; // granted after the queue emptied: nothing to run
          process.stdout.write(`[browser-selection] shard ${runner}/${plan.length} admission: granted after ${waitMs}ms (runner ${runner})\n`);
          await drain(runner, waitMs, runnerRegistry, granted?.childDescriptor || null);
        } finally {
          let released = false;
          const descendant = descendantState(runnerRegistry.ownershipDescriptor());
          if (descendant === 'DEAD') {
            try { released = granted?.release() !== false; } catch { /* retained and reported below */ }
          }
          if (!released) {
            const cleanupError = descendant === 'DEAD' ? 'lease release did not complete' : `descendant lifecycle ${descendant}`;
            runnerCleanupFailures.push({ runner, cleanupError, descendant });
            process.stderr.write(`[browser-selection] runner ${runner}: ${cleanupError}; admitted lease retained\n`);
          }
        }
      };
      const runners = [];
      if (plan.length > 1) {
        manifest.runnerRegistries = {};
        for (let runner = 2; runner <= plan.length; runner += 1) {
          const runnerRegistry = new ChildProcessRegistry({ registryPath: path.join(artifacts.root, `runner-${runner}-children.json`), parentRegistries: [lifecycleRegistry.ownershipDescriptor()] });
          manifest.runnerRegistries[runner] = runnerRegistry.ownershipDescriptor();
          const acquireFn = acquire || defaultShardAdmission(projectRoot, runnerRegistry.ownershipDescriptor());
          runners.push(admit(runner, acquireFn, runnerRegistry));
        }
      }
      runners.push(drain(1, null));
      await Promise.all(runners);
      // An execute() that threw is an infrastructure failure: surface the original error
      // (first by shard index) through the phase catch, after every shard has settled.
      manifest.admission.concurrent = ranOn.size;
      manifest.admission.observedPeakShards = peakShards || null;
      if (runnerCleanupFailures.length) manifest.admission.cleanupFailures = runnerCleanupFailures;
      const firstThrown = thrown.find((e) => e !== undefined);
      if (firstThrown !== undefined) throw firstThrown;
      if (admissionFailures.length) throw admissionFailures[0];
      const serialCount = manifest.shards.filter((s) => s.lease === 'serial').length;
      if (plan.length > 1) process.stdout.write(`[browser-selection] shards: ${plan.length} planned, ${ranOn.size} concurrent, ${serialCount} serial\n`);
      const settled = outcomes.filter(Boolean);
      const failures = settled.filter((o) => o.verdict === 'fail');
      const inconclusive = settled.filter((o) => o.verdict === 'inconclusive');
      manifest.execution = settled.length === 1
        ? { code: settled[0].record.code, signal: settled[0].record.signal, error: settled[0].record.error }
        : {
          code: failures.length ? 1 : (inconclusive.length || runnerCleanupFailures.length ? 3 : 0),
          signal: settled.find((o) => o.record.signal)?.record.signal || null,
          error: settled.find((o) => o.record.error)?.record.error || null,
        };
      manifest.state = 'execution-finished';
      // ONE extra shard, alone on the browser, reruns the failed files (same execute path, lease already held).
      const byFile = countCasesByFile(report);
      for (const o of settled) {
        if (o.verdict === 'fail' && !o.rerunnable) process.stdout.write(`[browser-selection] rerun skipped for ${o.label}: ${o.rerunSkipReason}\n`);
      }
      const rerun = await rerunFailedFilesOnce({
        outcomes: settled, projectRoot, planPath, readPlanContext, concurrency: peakShards || null,
        runOne: async (rerunFiles) => {
          const rerunOutput = path.join(artifacts.output, 'rerun');
          fs.mkdirSync(rerunOutput, { mode: 0o700 });
          const testRoot = path.join(projectRoot, 'tests', 'rendering');
          const rel = (f) => path.relative(testRoot, path.resolve(projectRoot, f)).split(path.sep).join('/');
          const cases = byFile ? rerunFiles.reduce((sum, f) => sum + (byFile.get(rel(f)) || 0), 0) : count;
          const budgetMs = resolveShardBudgetMs(cases, process.env, rerunFiles.length);
          const env = { ...childEnv, CTM_RENDER_RUN_ID: `${process.pid}-sel-rerun`, CTM_RENDER_OUTPUT_DIR: rerunOutput, CTM_RENDER_GLOBAL_TIMEOUT_MS: String(budgetMs) };
          const record = { budgetMs, label: 'rerun 1/1', files: [...rerunFiles], cases, outputDir: rerunOutput, code: null, signal: null, error: null, seconds: null };
          process.stdout.write(`[browser-selection] rerun 1/1 start: ${cases} cases, ${rerunFiles.length} files, budget ${Math.round(budgetMs / 1000)}s\n`);
          const started = Date.now();
          let result;
          const rerunArgs = [...args.slice(0, args.length - files.length), ...selectors(rerunFiles)];
          try { result = await execute(process.execPath, rerunArgs, { cwd: projectRoot, env, onSpawn: () => {}, timeoutMs: budgetMs + GRACE_MS, registry: lifecycleRegistry, registryEntry: { id: 'selected-rerun-1', role: 'browser-selected-rerun', command: process.execPath, args: rerunArgs } }); }
          catch (error) { result = { error, code: null, signal: null }; }
          record.seconds = Math.round((Date.now() - started) / 100) / 10;
          record.code = Number.isInteger(result?.code) ? result.code : null;
          record.signal = result?.signal || null;
          record.error = result?.error ? errorMessage(result.error) : null;
          record.timedOut = !!result?.timedOut; record.lifecycle = result?.lifecycle || null; record.terminationReason = result?.terminationReason || null;
          process.stdout.write(`[browser-selection] rerun 1/1 finish: code=${record.code} signal=${record.signal} in ${record.seconds}s\n`);
          const classified = classifyShard(record, rerunOutput, inventory.filter(row => rerunFiles.includes(row.file)));
          record.verdict = classified.verdict;
          if (classified.summary) record.summary = classified.summary;
          return { record, classified };
        },
      });
      if (rerun) manifest.rerun = { ...rerun.summary, shard: rerun.record };
      try { writeCoverageMap({ outputRoot: artifacts.output, projectRoot, planPath }); }
      catch (error) { process.stderr.write(`[browser-selection] coverage: map not written: ${errorMessage(error)}\n`); }
      // A red shard is resolved when every one of its failed files passed alone on the rerun.
      const resolved = (o) => o.rerunnable && rerun && [...o.failedByFile.keys()].every((f) => rerun.verdicts[f] === 'flaky');
      const unresolved = failures.filter((o) => !resolved(o));
      // A shard left unresolved only because its files' reruns did not finish is INCONCLUSIVE, not FAIL.
      const rerunOnlyInconclusive = (o) => o.rerunnable && rerun && [...o.failedByFile.keys()].every((f) => rerun.verdicts[f] === 'flaky' || rerun.verdicts[f] === 'inconclusive');
      const hardFailures = unresolved.filter((o) => !rerunOnlyInconclusive(o));
      for (const o of inconclusive) {
        const counts = o.summary?.counts || {};
        const notFinished = (counts.interrupted || 0) + Math.max(0, o.record.cases - (o.summary?.observed || 0));
        process.stdout.write(`[browser-selection] VERDICT: INCONCLUSIVE (${o.label} hit its ${Math.round(o.record.budgetMs / 1000)}s budget with no test failure; ${counts.passed || 0} passed, ${notFinished} not finished)\n`);
      }
      for (const o of hardFailures) process.stdout.write(`[browser-selection] VERDICT: FAIL (${o.label}: ${o.reason})\n`);
      const rerunUnproven = rerun?.inconclusive?.length || 0;
      if (!hardFailures.length && rerunUnproven) process.stdout.write(`[browser-selection] VERDICT: INCONCLUSIVE (rerun budget: ${rerunUnproven} file(s) unproven)\n`);
      // A retained admitted lease is not a shard verdict -- it is missing cleanup. The shard
      // verdicts above stay whatever the reporter said (pass); the run code must not be 0 while a
      // physical grant is still held, or the gate would release a slot it never actually freed.
      if (!hardFailures.length && runnerCleanupFailures.length) {
        for (const cleanup of runnerCleanupFailures) {
          process.stdout.write(`[browser-selection] VERDICT: INCONCLUSIVE (runner ${cleanup.runner} cleanup: ${cleanup.cleanupError}; descendant ${cleanup.descendant}; admitted lease retained)\n`);
        }
      }
      resultCode = hardFailures.length ? 1 : ((inconclusive.length || rerunUnproven || runnerCleanupFailures.length) ? 3 : 0);
      if (rerun?.flaky.length && resultCode === 0) {
        process.stdout.write(`[browser-selection] VERDICT: PASS (with ${rerun.flaky.length} FLAKY file(s), evidence ${rerun.appended ? 'appended to' : 'NOT appended to'} ${rerun.storePath})\n`);
      }
    }
  } catch (error) {
    manifest.state = 'failed';
    manifest.phase ||= 'failed-before-discovery';
    manifest.error = errorMessage(error);
    if (manifest.phase === 'discovery-invocation') {
      manifest.discoveryFailure = processFailure(error);
      if (error.stdout !== undefined) {
        try {
          writePrivateJson(artifacts.discovery, Buffer.isBuffer(error.stdout) ? error.stdout : String(error.stdout));
        } catch (artifactError) {
          secondaryErrors.push(artifactError);
          recordArtifactFailure(manifest, 'discovery-artifact', artifactError);
        }
      }
      if (error?.code === 'ETIMEDOUT') {
        manifest.state = 'discovery-inconclusive';
        manifest.discoveryFailure.kind = 'timeout';
        manifest.discoveryFailure.budgetMs = 60000;
        resultCode = 3;
        primaryError = null;
      }
    } else if (manifest.phase === 'execution') {
      manifest.execution = processFailure(error);
    }
    if (!(manifest.phase === 'discovery-invocation' && error?.code === 'ETIMEDOUT')) primaryError = error;
  }
  try {
    ensurePrivateOutput(artifacts.output);
  } catch (error) {
    if (primaryError) {
      secondaryErrors.push(error);
      recordArtifactFailure(manifest, 'output-normalization', error);
    } else {
      manifest.state = 'failed';
      manifest.phase = 'output-normalization';
      manifest.error = errorMessage(error);
      primaryError = error;
    }
  }
  try {
    writePrivateJson(artifacts.manifest, manifest);
  } catch (error) {
    if (primaryError) secondaryErrors.push(error);
    else primaryError = error;
  }
  if (artifactParent === undefined) {
    const retention = pruneRunDirs(artifacts.parent);
    if (retention.removed.length || retention.errors.length) {
      process.stdout.write(`[browser-selection] evidence retention: removed ${retention.removed.length} old run dir(s)${retention.errors.length ? `; ${retention.errors.length} error(s): ${retention.errors.slice(0, 3).join('; ')}` : ''}\n`);
    }
  }
  if (primaryError && secondaryErrors.length) {
    throw new AggregateError([primaryError, ...secondaryErrors], `${errorMessage(primaryError)}; selected browser artifact write also failed`);
  }
  if (primaryError) throw primaryError;
  return resultCode;
  } finally {
    lifecycleRegistry.retireParentLinks();
  }
}
// The unquarantined failing spec files of a previous run dir, deduped and sorted.
function failedFilesFromRun(runDir) {
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(path.join(runDir, 'manifest.json'), 'utf8')); }
  catch (error) { throw new Error(`cannot read manifest.json in ${runDir}: ${errorMessage(error)}`); }
  if (!manifest || !Array.isArray(manifest.shards)) throw new Error(`manifest.json in ${runDir} has no shards array`);
  const files = new Set();
  manifest.shards.forEach((shard, i) => {
    let failures = shard?.summary?.unquarantinedFailures;
    if (!shard?.summary) {
      const summaryPath = manifest.shards.length === 1
        ? path.join(runDir, 'playwright-output', 'run-summary.json')
        : path.join(runDir, 'playwright-output', `shard-${shard?.index || i + 1}`, 'run-summary.json');
      try { failures = JSON.parse(fs.readFileSync(summaryPath, 'utf8')).unquarantinedFailures; }
      catch (error) { throw new Error(`shard ${i + 1} has no summary and ${summaryPath} is unreadable: ${errorMessage(error)}`); }
    }
    for (const failure of Array.isArray(failures) ? failures : []) if (typeof failure?.file === 'string' && failure.file) files.add(failure.file);
  });
  return [...files].sort();
}

async function main(argv, run = runSelectedBrowser) {
  if (argv[0] === '--plan') {
    if (!argv[1]) throw new Error('--plan requires a persisted plan path');
    return run(argv.slice(2), { planPath: path.resolve(argv[1]) });
  }
  if (argv[0] === '--failed-from' || argv.some((arg) => arg.startsWith('--failed-from='))) {
    const runDir = argv[0] === '--failed-from' ? argv[1] : argv[0].slice('--failed-from='.length);
    const extra = argv[0] === '--failed-from' ? argv.slice(2) : argv.slice(1);
    if (!runDir || extra.length) throw new Error('--failed-from takes exactly one run dir and no spec files');
    const files = failedFilesFromRun(path.resolve(runDir));
    if (!files.length) { process.stdout.write(`[browser-selection] rerun: nothing failed in ${runDir}\n`); return 0; }
    let age = 'unknown';
    try { age = formatReceiptAge(Date.now() - fs.statSync(path.join(path.resolve(runDir), 'manifest.json')).mtimeMs); }
    catch (error) { age = `unknown (${errorMessage(error)})`; }
    process.stdout.write(`[browser-selection] rerun: ${files.length} files from ${runDir} (receipt age ${age})\n`);
    return run(files);
  }
  return run(argv);
}
if (require.main === module) main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((error) => {
  const admission = isAdmissionError(error);
  process.stderr.write(`${admission ? formatAdmissionFailure('browser-selection', error) : `[browser-selection] ${error.message}`}\n`);
  process.exitCode = admission ? ADMISSION_EXIT_CODE : 1;
});
module.exports = { EXCLUDED_CASES, classifyShard, countCases, countCasesByFile, partitionFiles, resolveShardCount, resolveShardBudgetMs, formatReceiptAge, runSelectedBrowser, parsePsFootprint, parsePsCpuTime, parsePsTree, footprintForTree, defaultFootprintSample, createFootprintSampler, failedFilesFromRun, writeCoverageMap, executedSpecs, main };
