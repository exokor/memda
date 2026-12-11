'use strict';

// The host fseventsd sampler.
//
// Why it exists: fseventsd can grow to a large RSS and nothing in this repo
// recorded it. That earlier attempt proved hard to measure and is superseded by
// this module: prove the sampler is alive (>= 1 row/hour of primary uptime), parse every JetsamEvent,
// and attach a producer attribution to every growth event so "our trees are not the producer"
// is a number instead of a feeling.
//
// Rules it obeys:
//   * read-only instrumentation: it never starts, signals or heals fseventsd, never calls
//     sudo/vmmap/sample/footprint, and never deletes anything;
//   * every child process is ASYNC (execFile with a timeout, never execFileSync);
//   * a metric is `top -l 1 -pid <pid> -stats pid,mem,cmprs` (no sudo; ~2.5 s wall) — chosen
//     over vmmap (it suspends the target) and ps RSS (it excludes compressed pages);
//   * every failure becomes an `error` row in the log; tick() never throws into the server.
//
// It runs inside the primary CTM process (launchd com.memda.server, survives reboot) — see
// server.js's registration block, gated by shouldRunSampler().

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
// The
// sampler ticks on a TIMER (timer:host-fseventsd-sampler, every 30 min), so its `pgrep`/`top`
// children launch through the spawn broker — node's own execFile forks the whole 3-4 GB CTM
// process on the calling thread. Outside a process that called startBroker() (and every test)
// lib/process-launch is a byte-for-byte child_process pass-through; the callback contract and
// `{ stdout, stderr }`-shaped result are identical, so runChild() is unchanged.
const { execFile: defaultExecFile } = require('./process-launch');
// The census child is named by script, not by the `bin/` literal the export renames to `tools/`.
const { binScript } = require('@memda/shared/repo-root');

const SAMPLE_INTERVAL_MS = 30 * 60_000;
const GROWTH_ATTRIBUTION_BYTES = 256 * 1024 * 1024;
const ATTRIBUTION_MIN_GAP_MS = 6 * 60 * 60_000;
// One `top` per sample, async, bounded.
const TOP_TIMEOUT_MS = 10000;
// The attribution child runs `fs-event-census.js --seconds 30`, bounded at 60 s.
const ATTRIBUTION_TIMEOUT_MS = 60000;
const ATTRIBUTION_SECONDS = 30;
const ATTRIBUTION_MAX_BUFFER = 8 * 1024 * 1024;
const JETSAM_DIR = '/Library/Logs/DiagnosticReports';
// `memoryStatus.pageSize` (16384 on Apple silicon); 16384 is the documented fallback.
const FALLBACK_PAGE_SIZE = 16384;
const DEFAULT_LOG_PATH = path.join(os.homedir(), '.memda', 'logs', 'host-fseventsd.jsonl');
const STATE_FILE_NAME = 'host-fseventsd.state.json';

// ---------------------------------------------------------------------------
// Gating. server.js inlines this condition; the predicate is
// exported so the gating itself is unit-testable without booting a server.
// ---------------------------------------------------------------------------
function shouldRunSampler({ platform = process.platform, devPort = '', flag = '1' } = {}) {
  return platform === 'darwin' && !devPort && String(flag) !== '0';
}

// ---------------------------------------------------------------------------
// parseTopLine (pure): the last line of
//   top -l 1 -pid <pid> -stats pid,mem,cmprs
// looks like `29548  2262M 637M`. Units may be B/K/M/G and may carry a +/- delta marker
// (either side; the magnitude is what the row is about). Returns
// { pid, memBytes, cmprsBytes } or null (e.g. for the `PID MEM CMPrS` header).
// ---------------------------------------------------------------------------
const TOP_ROW_RE = /^(\d+)\s+([+-]?[\d.]+)\s*([BKMG])?([+-])?\s+([+-]?[\d.]+)\s*([BKMG])?([+-])?$/;
const UNIT_MULTIPLIERS = { B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3 };

function unitToBytes(value, unit) {
  const n = Math.abs(Number(value));
  if (!Number.isFinite(n)) return null;
  const multiplier = UNIT_MULTIPLIERS[String(unit || '').toUpperCase()] || 1;
  return Math.round(n * multiplier);
}

function parseTopLine(line) {
  const s = String(line === null || line === undefined ? '' : line).trim();
  if (s === '') return null;
  const m = s.match(TOP_ROW_RE);
  if (!m) return null;
  const memBytes = unitToBytes(m[2], m[3]);
  const cmprsBytes = unitToBytes(m[5], m[6]);
  if (memBytes === null || cmprsBytes === null) return null;
  return { pid: Number(m[1]), memBytes, cmprsBytes };
}

function lastNonEmptyLine(text) {
  const lines = String(text === null || text === undefined ? '' : text).split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].trim() !== '') return lines[i];
  }
  return '';
}

// ---------------------------------------------------------------------------
// runChild: one bounded async child, accepting BOTH the callback shape real execFile uses and the
// promise shape a test fake returns (a fake then needs no callback plumbing). It shares this with
// lib/host-fsevents-monitor.js so the probe/log children have ONE launch site to review.
// ---------------------------------------------------------------------------
function runChild(execFile, file, args, options) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    const callback = (err, stdout, stderr) => {
      if (err) settle(reject, err);
      else settle(resolve, { stdout: String(stdout === null || stdout === undefined ? '' : stdout), stderr: String(stderr === null || stderr === undefined ? '' : stderr) });
    };
    let returned;
    try {
      returned = execFile(file, args, options, callback);
    } catch (err) {
      settle(reject, err);
      return;
    }
    // HANDLE: an injected promise-style stand-in (a test fake) resolves instead of calling
    // back; accept either shape so the fake needs no callback plumbing.
    if (returned && typeof returned.then === 'function') {
      returned.then(
        (value) => settle(resolve, {
          stdout: String(value && value.stdout !== undefined ? value.stdout : (value === undefined ? '' : value)),
          stderr: String(value && value.stderr !== undefined ? value.stderr : ''),
        }),
        (err) => settle(reject, err),
      );
    }
  });
}

async function sampleOnce({ execFile = defaultExecFile, now = Date.now } = {}) {
  const at = now();
  try {
    const pidOut = await runChild(execFile, 'pgrep', ['-x', 'fseventsd'], { timeout: TOP_TIMEOUT_MS });
    const pid = Number(String(pidOut.stdout).trim().split('\n')[0]);
    if (!Number.isFinite(pid) || pid <= 0) return { at, error: 'pgrep -x fseventsd returned no pid' };
    const topOut = await runChild(
      execFile,
      'top',
      ['-l', '1', '-pid', String(pid), '-stats', 'pid,mem,cmprs'],
      { timeout: TOP_TIMEOUT_MS },
    );
    const raw = lastNonEmptyLine(topOut.stdout);
    const parsed = parseTopLine(raw);
    if (!parsed) return { at, error: `unparsable top row ${JSON.stringify(raw)}` };
    return { at, pid, memBytes: parsed.memBytes, cmprsBytes: parsed.cmprsBytes, raw };
  } catch (err) {
    return { at, error: String((err && err.message) || err) };
  }
}

// ---------------------------------------------------------------------------
// readNewJetsam: every JetsamEvent-*.ips newer than `lastSeen`, oldest first.
// Format: line 1 is a JSON header, the rest is one JSON body carrying
// memoryStatus.pageSize, largestProcess, date and processes[] entries with name/rpages.
// Returns [{ file, date, largestProcess, fseventsdBytes, pageSize }] — plus `error` when a
// single file could not be read or parsed (the caller turns that into an `error` row).
// ---------------------------------------------------------------------------
async function readNewJetsam({ dir = JETSAM_DIR, lastSeen = '', fsImpl = fs } = {}) {
  const io = fsImpl && fsImpl.promises ? fsImpl.promises : fsImpl;
  let names;
  try {
    names = await io.readdir(dir);
  } catch (err) {
    // HANDLE: a host with no JetsamEvent directory (or no read permission) simply has no
    // reports to ingest; that is not a sampler failure.
    if (err && (err.code === 'ENOENT' || err.code === 'EACCES' || err.code === 'EPERM' || err.code === 'ENOTDIR')) return [];
    throw err; // RETHROW: EMFILE/EIO are real problems worth an error row.
  }
  const since = String(lastSeen || '');
  const files = names
    .filter((name) => /^JetsamEvent-.*\.ips$/.test(name) && name > since)
    .sort();
  const rows = [];
  for (const file of files) {
    rows.push(await readJetsamFile(dir, file, io));
  }
  return rows;
}

async function readJetsamFile(dir, file, io) {
  const pageSizeFallback = { file, date: null, largestProcess: null, fseventsdBytes: null, pageSize: FALLBACK_PAGE_SIZE };
  let text;
  try {
    text = String(await io.readFile(path.join(dir, file), 'utf8'));
  } catch (err) {
    return { ...pageSizeFallback, error: `read failed: ${(err && err.message) || err}` };
  }
  const newline = text.indexOf('\n');
  const headerText = newline === -1 ? text : text.slice(0, newline);
  const bodyText = newline === -1 ? '' : text.slice(newline + 1);
  let header = null;
  let body = null;
  try {
    header = JSON.parse(headerText);
  } catch {
    /* expected: a truncated/foreign .ips header must not abort the remaining reports */
  }
  try {
    body = JSON.parse(bodyText);
  } catch {
    /* expected: a truncated/foreign .ips body is reported as a per-file error below */
  }
  if (!body || typeof body !== 'object') {
    return { ...pageSizeFallback, date: (header && header.timestamp) || null, error: 'body is not JSON' };
  }
  const pageSize = Number(body.memoryStatus && body.memoryStatus.pageSize) || FALLBACK_PAGE_SIZE;
  const processes = Array.isArray(body.processes) ? body.processes : [];
  const entry = processes.find((row) => row && row.name === 'fseventsd');
  const rpages = entry && Number(entry.rpages);
  return {
    file,
    date: body.date || (header && header.timestamp) || null,
    largestProcess: body.largestProcess === undefined ? null : body.largestProcess,
    fseventsdBytes: Number.isFinite(rpages) ? rpages * pageSize : null,
    pageSize,
    lifetimeMax: entry && entry.lifetimeMax !== undefined ? entry.lifetimeMax : null,
  };
}

// ---------------------------------------------------------------------------
// createSampler: append-only JSONL rows + a sibling state file so a restart keeps the growth
// baseline (and does not re-ingest every JetsamEvent again).
//   { kind: 'sample',      at, pid, memBytes, cmprsBytes }
//   { kind: 'jetsam',      at, file, date, largestProcess, fseventsdBytes }
//   { kind: 'attribution', at, memBytes, deltaBytes, census: { total, perSecond, categories, families }, trigger? }
//                          `trigger: 'health-transition'` marks the attributeNow() row (it ignores
//                          the 6 h gap and carries no memBytes/deltaBytes — see the monitor).
//   { kind: 'error',       at, stage, message }
// ---------------------------------------------------------------------------
function defaultState() {
  return { version: 1, lastJetsam: '', lastSample: null, lastAttributionAt: null, updatedAt: null };
}

function createSampler({
  logPath = DEFAULT_LOG_PATH,
  repoRoot,
  now = Date.now,
  execFile = defaultExecFile,
  homeDir = os.homedir(),
  tmpDir = os.tmpdir(),
  // Extra trees the attribution census measures, beyond tmp and the data dir. Callers pass the
  // workspace root(s) they care about; the default is the repo tree only, so nothing owner-specific
  // is baked in.
  censusRoots = null,
  jetsamDir = JETSAM_DIR,
} = {}) {
  const resolvedLogPath = logPath;
  const statePath = path.join(path.dirname(resolvedLogPath), STATE_FILE_NAME);
  let state = null;

  async function appendRow(row) {
    await fs.promises.mkdir(path.dirname(resolvedLogPath), { recursive: true });
    await fs.promises.appendFile(resolvedLogPath, `${JSON.stringify(row)}\n`, { mode: 0o600 });
  }

  // REPORT: an unwritable log must not stop the sampler from trying again next tick, so the
  // caller sees the failure through console.warn in the server's timer callback.
  async function appendRowSafe(row) {
    try {
      await appendRow(row);
    } catch (err) {
      process.stderr.write(`[fseventsd-sampler] log write failed: ${(err && err.message) || err}\n`);
    }
  }

  async function loadState() {
    if (state) return state;
    try {
      const parsed = JSON.parse(String(await fs.promises.readFile(statePath, 'utf8')));
      state = { ...defaultState(), ...parsed };
      return state;
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        await appendRowSafe({ kind: 'error', at: now(), stage: 'state-read', message: String((err && err.message) || err) });
      }
      state = defaultState();
      return state;
    }
  }

  async function saveState() {
    const tmp = `${statePath}.${process.pid}.tmp`;
    state.updatedAt = new Date(now()).toISOString();
    await fs.promises.writeFile(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
    await fs.promises.rename(tmp, statePath);
  }

  // The attribution snapshot: one census run over the producers we own.
  async function runAttributionCensus() {
    const extraRoots = Array.isArray(censusRoots) ? censusRoots : (repoRoot ? [repoRoot] : []);
    const args = [
      binScript('fs-event-census.js', __dirname, { root: repoRoot }),
      '--seconds', String(ATTRIBUTION_SECONDS),
      '--json',
      '--families',
      '--root', tmpDir,
      '--root', path.join(homeDir, '.memda'),
      ...extraRoots.flatMap((root) => ['--root', root]),
    ];
    const { stdout } = await runChild(execFile, process.execPath, args, {
      timeout: ATTRIBUTION_TIMEOUT_MS,
      maxBuffer: ATTRIBUTION_MAX_BUFFER,
    });
    const parsed = JSON.parse(stdout);
    return {
      total: parsed.total,
      perSecond: parsed.perSecond,
      categories: (Array.isArray(parsed.categories) ? parsed.categories : []).map((row) => ({
        name: row.name, count: row.count, share: row.share, newUnique: row.newUnique,
      })),
      families: Array.isArray(parsed.families)
        ? parsed.families.map((row) => ({ name: row.name, count: row.count, newUnique: row.newUnique }))
        : [],
    };
  }

  async function ingestJetsam(current) {
    let rows;
    try {
      rows = await readNewJetsam({ dir: jetsamDir, lastSeen: current.lastJetsam });
    } catch (err) {
      await appendRowSafe({ kind: 'error', at: now(), stage: 'jetsam', message: String((err && err.message) || err) });
      return;
    }
    for (const row of rows) {
      if (row.error) {
        await appendRowSafe({ kind: 'error', at: now(), stage: 'jetsam-parse', message: `${row.file}: ${row.error}` });
      } else {
        await appendRowSafe({
          kind: 'jetsam',
          at: now(),
          file: row.file,
          date: row.date,
          largestProcess: row.largestProcess,
          fseventsdBytes: row.fseventsdBytes,
        });
      }
      // HANDLE: the name advances even for an unparsable report — .ips files are immutable,
      // so re-reading one every 30 min would only repeat the same error row forever.
      current.lastJetsam = row.file;
    }
  }

  async function maybeAttribute(current, sample) {
    const prev = current.lastSample;
    if (!prev || !Number.isFinite(prev.memBytes) || !Number.isFinite(sample.memBytes)) return;
    const deltaBytes = sample.memBytes - prev.memBytes;
    if (deltaBytes <= GROWTH_ATTRIBUTION_BYTES) return;
    if (current.lastAttributionAt !== null && sample.at - current.lastAttributionAt < ATTRIBUTION_MIN_GAP_MS) return;
    try {
      const census = await runAttributionCensus();
      await appendRowSafe({ kind: 'attribution', at: sample.at, memBytes: sample.memBytes, deltaBytes, census });
      current.lastAttributionAt = sample.at;
    } catch (err) {
      // REPORT: no attribution time is recorded, so the next sample retries (the 6 h gap only
      // bounds successes). The absence is visible as an `error` row beside the growth.
      await appendRowSafe({ kind: 'error', at: sample.at, stage: 'attribution', message: String((err && err.message) || err) });
    }
  }

  // The attribution the health
  // monitor runs at a healthy -> degraded transition. It is the SAME census as the growth path, but
  // it ignores ATTRIBUTION_MIN_GAP_MS — a degradation is worth a row even if a growth attribution
  // ran minutes ago, and the 6 h gap would otherwise suppress exactly the evidence that row asks for.
  // It deliberately does NOT update lastAttributionAt, so the growth path's own gap is unaffected.
  // NOTE: the census meters with fs.watch, so on a DEGRADED host (the very case that calls this) it
  // undercounts what it cannot see; the row is still the best producer snapshot available then.
  async function attributeNow() {
    const at = now();
    try {
      const census = await runAttributionCensus();
      await appendRowSafe({ kind: 'attribution', at, memBytes: null, deltaBytes: null, trigger: 'health-transition', census });
    } catch (err) {
      // REPORT: the transition is already recorded by the monitor; a failed census is an `error`
      // row beside it, never a throw into the caller's tick.
      await appendRowSafe({ kind: 'error', at, stage: 'attribution-now', message: String((err && err.message) || err) });
    }
  }

  async function tick() {
    let current;
    let sample;
    try {
      current = await loadState();
      sample = await sampleOnce({ execFile, now });
      if (sample.error) {
        await appendRowSafe({ kind: 'error', at: sample.at, stage: 'sample', message: sample.error });
        return;
      }
      await appendRowSafe({ kind: 'sample', at: sample.at, pid: sample.pid, memBytes: sample.memBytes, cmprsBytes: sample.cmprsBytes });
      await ingestJetsam(current);
      await maybeAttribute(current, sample);
      current.lastSample = { at: sample.at, memBytes: sample.memBytes };
      await saveState();
    } catch (err) {
      // REPORT: tick() is called from a named interval and from a boot timer; a rejection
      // there would only be logged by the caller, so it is recorded here as an error row.
      await appendRowSafe({
        kind: 'error',
        at: now(),
        stage: 'tick',
        message: String((err && err.message) || err),
      });
    }
  }

  return {
    tick,
    // The health transition's attribution (same census, no 6 h gap, trigger-tagged).
    attributeNow,
    // Test/ops surface (read-only): where rows and state live.
    logPath: resolvedLogPath,
    statePath,
    loadState,
  };
}

module.exports = {
  SAMPLE_INTERVAL_MS,
  GROWTH_ATTRIBUTION_BYTES,
  ATTRIBUTION_MIN_GAP_MS,
  ATTRIBUTION_SECONDS,
  DEFAULT_LOG_PATH,
  JETSAM_DIR,
  STATE_FILE_NAME,
  FALLBACK_PAGE_SIZE,
  createSampler,
  parseTopLine,
  readNewJetsam,
  runChild,
  sampleOnce,
  shouldRunSampler,
};
