'use strict';

// server-side counterpart to the client's Poisson-scheduled memory sampler
// (public/js/client-health-main.js:136-147) -- "the server gets the same memory
// time-series the client got". Writes one compact row per tick via the injected
// `record` callback (server.js binds it to recordSessionDiagnostic('__host__',
// 'server-memory', sample)). No metrics server, no new port --
// the existing session_diagnostics ring is the sink.
//
// Dependency-injected end to end (random/exec/scheduleTimer/now/buildLedgerInput/
// footprintSampler) so this is unit-testable without spawning a real child process
// per test and without coupling to server.js's boot-time object graph.

const { execFile } = require('child_process');
const { promisify } = require('util');
const { buildMemoryLedger } = require('./memory-ledger');
const { registerFlag, boolFlag } = require('./env-flags');
// main-thread's own live zstd context count. The archive codec keeps this
// per-thread, so requiring it here reads the MAIN isolate's count (workers report their own).
const { liveDecoderCount } = require('./transcript-archive-codec');

registerFlag('CTM_SERVER_MEMORY_SAMPLER', {
  kind: 'bool',
  default: true,
  desc: 'Sample bounded server and child-process memory diagnostics.',
  expires: null,
});

const execFileAsync = promisify(execFile);

const SCHEMA_VERSION = 1;

// Poisson-process inter-sample delay, clamped -- identical formula to
// computeClientMemoryDelayMs (public/js/client-health-main.js:136-141), parameterized
// so the server can use its own (much longer) mean/min/max.
function computeServerMemoryDelayMs(meanMs, minMs, maxMs, randomValue) {
  const r = Math.min(0.999999999, Math.max(0, Number(randomValue) || 0));
  const draw = -Math.log(1 - r) * meanMs;
  return Math.max(minMs, Math.min(maxMs, draw));
}

function roundMB(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n)) return null;
  return Math.round((n / (1024 * 1024)) * 10) / 10;
}

function roundKBToMB(kb) {
  const n = Number(kb);
  if (!Number.isFinite(n)) return null;
  return Math.round((n / 1024) * 10) / 10;
}

// Parses `ps -o pid=,rss=` output (one "<pid> <rssKB>" pair per line, no header
// since the `=` suffix on each field name suppresses it) into pid -> rssMB.
function parsePsRssOutput(stdout) {
  const map = new Map();
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\s+(\d+)$/);
    if (!m) continue;
    map.set(Number(m[1]), roundKBToMB(Number(m[2])));
  }
  return map;
}

// Keeps only numeric byte/count-style summary fields from a pool/cache status object
// -- never nested objects/arrays -- so the row stays small (row target < 4KB) and
// bounded regardless of how much detail the full ledger carries (e.g. mcpGateway's
// per-server map). Bare numbers pass through unchanged.
function numericSummary(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (!value || typeof value !== 'object') return null;
  const out = {};
  let any = false;
  for (const [key, v] of Object.entries(value)) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      out[key] = v;
      any = true;
    } else if (typeof v === 'boolean') {
      out[key] = v;
      any = true;
    }
  }
  return any ? out : null;
}

// Compacts the full buildMemoryLedger() output down to "byte/count summary
// numbers" subset -- additive instrument, not a replacement for the full ledger
// diagnostics route.
function compactLedgerSubset(ledger) {
  const caches = {};
  for (const [owner, status] of Object.entries(ledger?.caches || {})) {
    const summary = numericSummary(status);
    if (summary) caches[owner] = summary;
  }
  const pools = {};
  for (const [key, value] of Object.entries(ledger?.pools || {})) {
    const summary = numericSummary(value);
    if (summary !== null) pools[key] = summary;
  }
  return { pools, caches };
}

function createServerMemorySampler(options = {}) {
  const {
    meanMs = 300_000,
    minMs = 60_000,
    maxMs = 900_000,
    record,
    listProcesses,
    enabled = boolFlag('CTM_SERVER_MEMORY_SAMPLER', true),
    random = Math.random,
    scheduleTimer = setTimeout,
    clearTimer = clearTimeout,
    exec = execFileAsync,
    platform = process.platform,
    // Optional: () => ledger-input object accepted by buildMemoryLedger (lib/memory-ledger.js).
    // Defaults to no extra pool/cache visibility -- server.js's wiring supplies the real
    // reader over already-constructed module-scope caches (no new plumbing).
    buildLedgerInput = () => ({}),
    // Optional: { sampleFootprints(pids): Promise<Map<pid, mb|null>> } -- reuses the
    // existing footprint-based mechanism
    // rather than inventing a new footprint path. Omitted -> physFootprintMB
    // is always null, never faked.
    footprintSampler = null,
    // Optional { sampleMirrors(): Promise<mirror[]> } --
    // the same getMirrorsReport()/requestPoolMirrorsReport() shape perf-summary already
    // reads (server.js), reused here rather than a second mirrors path. Omitted ->
    // poolHost.attributedMB/baseMB stay null (unknown), never fabricated as 0.
    mirrorsSampler = null,
    // () => [{ owner, memory: { heapUsed, external, arrayBuffers,
    // liveDecoders } }] in raw bytes -- read from the read-pool/db-owner worker clients. Omitted ->
    // workers[] is empty and workersTotal sums are 0 (never fabricated from nothing).
    workersSource = () => [],
    // () => any JSON-safe value describing the work in flight when the row
    // was taken (read-pool ops, db-owner pending ops, recent main-loop spans). Stored verbatim on the
    // row as `inFlight`; a throw or an absent source yields null ("unknown"), never a lost row.
    inFlightSource = () => null,
    // Optional { sampleFootprintRegions(pid): Promise<{ totalMB, top }|null> }
    // -- the CATEGORIZED `/usr/bin/footprint` read (lib/session-resource-sampler.js), a fresh spawn per
    // call rather than the TTL-cached sampleFootprints() summary, so the region that just grew is
    // named. Omitted -> main.regions stays null, never fabricated.
    regionSampler = null,
    now = () => Date.now(),
    // Injectable so a test isn't forced to monkey-patch the process-global console (which
    // would race other concurrently-running tests in the same file).
    logger = console,
  } = options;
  // The base-MB log line is a once-per-hour signal, not a once-per-sweep one -- the
  // Poisson sweep interval (60s-900s by default) is far tighter than that, so this gate is
  // independent of the sweep's own scheduling.
  let lastPoolHostBaseLogAt = -Infinity;
  // The last sample's main rss/footprint, so earlier callers (the pressure timer,
  // the perf-lag memory line) can attribute against the previous row without a second sample.
  let _lastMain = null;
  // The last recorded sample, for lastExtras() (perf-tracker feeds the [perf-lag] line).
  let _lastSample = null;
  // An in-flight sample, so a step-triggered sample can never run concurrently with the
  // Poisson tick (or with another step sample) and double-record a row.
  let _sampleInFlight = false;

  // Reads workersSource() and compacts each worker to the row-sized shape: MB-rounded heap/external/
  // arrayBuffers plus a non-negative integer liveDecoders (0 when the worker does not report it).
  function readWorkerMemory() {
    let list;
    try {
      list = (typeof workersSource === 'function' ? workersSource() : []) || [];
    } catch {
      /* expected: a worker client can be mid-restart; a failed read visits zero workers, not a throw */
      list = [];
    }
    const workers = [];
    let heap = 0;
    let external = 0;
    let arrayBuffers = 0;
    let liveDecoders = 0;
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const memory = entry.memory && typeof entry.memory === 'object' ? entry.memory : {};
      const heapUsedMB = roundMB(memory.heapUsed);
      const externalMB = roundMB(memory.external);
      const arrayBuffersMB = roundMB(memory.arrayBuffers);
      const decoderCount = Math.max(0, Math.floor(Number(memory.liveDecoders) || 0));
      workers.push({
        owner: entry.owner != null ? String(entry.owner) : 'unknown',
        heapUsedMB,
        externalMB,
        arrayBuffersMB,
        liveDecoders: decoderCount,
      });
      if (heapUsedMB != null) heap += heapUsedMB;
      if (externalMB != null) external += externalMB;
      if (arrayBuffersMB != null) arrayBuffers += arrayBuffersMB;
      liveDecoders += decoderCount;
    }
    const round1 = (n) => Math.round(n * 10) / 10; // re-round the sum so it equals sum(workers[].x) exactly
    return {
      workers,
      workersTotal: {
        heapUsedMB: round1(heap),
        externalMB: round1(external),
        arrayBuffersMB: round1(arrayBuffers),
        liveDecoders,
      },
    };
  }

  // The in-flight snapshot for this row. A broken/absent source reports null rather than
  // failing the tick (same disposition as readWorkerMemory above).
  function readInFlight() {
    try {
      return (typeof inFlightSource === 'function' ? inFlightSource() : null) ?? null;
    } catch {
      /* expected: the read-pool/db-owner clients can be mid-restart; "unknown in flight" beats a lost row */
      return null;
    }
  }

  async function sampleProcessesRss(pids) {
    if (!pids.length) return new Map();
    const psCommand = platform === 'darwin' ? '/bin/ps' : 'ps';
    try {
      // ONE spawn for every requested pid, never one per process.
      const { stdout } = await exec(
        psCommand,
        ['-o', 'pid=,rss=', '-p', pids.join(',')],
        { timeout: 5_000, maxBuffer: 1024 * 1024 },
      );
      return parsePsRssOutput(stdout);
    } catch {
      // Dead pids / no matching process / ps unavailable -- tolerate, return empty so
      // callers fall back to null rssMB per process rather than throwing the whole tick.
      return new Map();
    }
  }

  // Single entry point (Poisson tick and sampleIfStep both route here) so an in-flight guard can
  // never double-record: a second call while one is running returns null rather than stacking a row.
  async function sampleOnce(options = {}) {
    if (_sampleInFlight) return null;
    _sampleInFlight = true;
    try {
      return await _sampleOnceCore(options && typeof options === 'object' ? options : {});
    } finally {
      _sampleInFlight = false;
    }
  }

  async function _sampleOnceCore(options) {
    const reason = options.reason ? String(options.reason) : 'poisson';
    const callerRssMB = Number.isFinite(Number(options.rssMB)) ? Number(options.rssMB) : null;
    const procList = (typeof listProcesses === 'function' ? listProcesses() : []) || [];
    const pids = procList
      .map((p) => Number(p && p.pid))
      .filter((pid) => Number.isInteger(pid) && pid > 0);

    const rssByPid = await sampleProcessesRss(pids);

    let footprintByPid = new Map();
    if (footprintSampler && typeof footprintSampler.sampleFootprints === 'function') {
      try {
        footprintByPid = await footprintSampler.sampleFootprints(pids);
      } catch {
        footprintByPid = new Map();
      }
    }

    const procs = procList.map((p) => {
      const pid = Number(p && p.pid);
      return {
        role: p && p.role != null ? String(p.role) : 'unknown',
        pid: Number.isInteger(pid) && pid > 0 ? pid : null,
        rssMB: rssByPid.has(pid) ? rssByPid.get(pid) : null,
        physFootprintMB: footprintByPid.has(pid) ? footprintByPid.get(pid) : null,
      };
    });

    const mu = process.memoryUsage();
    const mainProc = procs.find((p) => p.role === 'main') || null;
    const poolProc = procs.find((p) => p.role === 'session-host-pool') || null;
    // The MAIN process' categorized footprint regions -- the only read that can NAME the
    // category behind a step (the footprint swings are entirely "Malloc Large"). `null` (never
    // fabricated) when unwired, when the main pid is unknown, or when the read failed.
    let regions = null;
    if (regionSampler && typeof regionSampler.sampleFootprintRegions === 'function' && mainProc && mainProc.pid) {
      try {
        regions = (await regionSampler.sampleFootprintRegions(mainProc.pid)) ?? null;
      } catch {
        /* expected: /usr/bin/footprint can be missing, denied or killed; the row must still record */
        regions = null;
      }
    }
    const main = {
      heapUsedMB: roundMB(mu.heapUsed),
      externalMB: roundMB(mu.external),
      arrayBuffersMB: roundMB(mu.arrayBuffers),
      // Pull the same rss/footprint this sampler already
      // computed into procs[] above onto `main` too, so a reader of just the compact `main`
      // object (as opposed to scanning procs[] for role==='main') gets both numbers without
      // a second lookup.
      rssMB: mainProc ? mainProc.rssMB : null,
      footprintMB: mainProc ? mainProc.physFootprintMB : null,
      // Main-thread's OWN live zstd contexts (workers report theirs separately).
      liveDecoders: liveDecoderCount(),
      // Categorized footprint regions of this same pid (null when unwired/unsampled).
      regions,
    };
    // Per-worker heap/external/arrayBuffers + live decoder count, summed
    // into workersTotal so the row explains what the main isolate's process.memoryUsage() cannot.
    const { workers, workersTotal } = readWorkerMemory();
    // Every byte getMirrorsReport() can now
    // attribute to a session (mirror buffer + revision-store + recentFrames + live-evidence),
    // summed the SAME way memory-ledger's mirrorAttributedBytesTotal does. `null` (not 0)
    // when no mirrorsSampler was wired or the round trip failed -- "unknown", never "zero
    // sessions attributed".
    let mirrors = null;
    if (mirrorsSampler && typeof mirrorsSampler.sampleMirrors === 'function') {
      try {
        const result = await mirrorsSampler.sampleMirrors();
        mirrors = Array.isArray(result) ? result : null;
      } catch {
        /* expected: the pooled host can be absent or mid-restart when a Poisson sample fires;
 attribution then reports null for this sample rather than failing the host record*/
        mirrors = null;
      }
    }
    const attributedMB = mirrors
      ? roundMB(mirrors.reduce((sum, m) => sum
        + (Math.max(0, Number(m?.estBytes)) || 0)
        + (Math.max(0, Number(m?.revisionStoreBytes)) || 0)
        + (Math.max(0, Number(m?.recentFramesBytes)) || 0)
        + (Math.max(0, Number(m?.liveEvidenceBytes)) || 0), 0))
      : null;
    // Same idea for the pooled session-host process, when the caller's listProcesses()
    // enumerates one (lib/server-memory-sampler-runtime.js serverProcessList() does).
    // `null`, not absent, when there is no pooled host in this run's process list.
    // The base is footprintMB - attributedMB -- the pool host's OWN weight (module load,
    // xterm, node runtime) once every session's attributed bytes are subtracted out. `null`
    // when either side is null (footprint unsampled, or mirrors attribution unavailable).
    const baseMB = (poolProc && poolProc.physFootprintMB != null && attributedMB != null)
      ? Math.round((poolProc.physFootprintMB - attributedMB) * 10) / 10
      : null;
    const poolHost = poolProc
      ? { rssMB: poolProc.rssMB, footprintMB: poolProc.physFootprintMB, attributedMB, baseMB }
      : null;
    // The base-MB figure is the number a later residual-gap analysis
    // starts from -- log it once an hour (not once a sweep) so it is discoverable without
    // needing to poll a diagnostics route.
    if (poolHost && poolHost.baseMB != null && now() - lastPoolHostBaseLogAt >= 3_600_000) {
      lastPoolHostBaseLogAt = now();
      logger.log(
        `[memory] pool-host base ${poolHost.baseMB} MB `
        + `(footprint ${poolHost.footprintMB} MB − attributed ${poolHost.attributedMB} MB `
        + `across ${mirrors.length} sessions)`,
      );
    }

    let ledgerInput = {};
    try {
      ledgerInput = (typeof buildLedgerInput === 'function' ? buildLedgerInput() : {}) || {};
    } catch {
      ledgerInput = {};
    }
    let fullLedger = {};
    try {
      fullLedger = buildMemoryLedger(ledgerInput);
    } catch {
      fullLedger = {};
    }
    const ledger = compactLedgerSubset(fullLedger);

    // The work in flight at sample time, so a step in rss/footprint can be read against
    // what was running when it happened (`null` = unknown/not wired).
    const inFlight = readInFlight();
    const sample = { schemaVersion: SCHEMA_VERSION, reason, procs, main, poolHost, ledger, workers, workersTotal, inFlight };
    if (typeof record === 'function') {
      try { record('server-memory', sample); } catch { /* expected: a broken diagnostic sink must not break the sampler loop itself */ }
    }
    // Remember this row's main rss/footprint so the next step check (and the
    // perf-lag memory line) reads the previous row rather than re-sampling. Prefer the ps-derived
    // rss; fall back to the caller's own process.memoryUsage().rss when ps could not report it.
    const prevRssMB = _lastMain ? _lastMain.rssMB : null;
    const nowRssMB = main.rssMB != null ? main.rssMB : callerRssMB;
    _lastMain = { rssMB: nowRssMB, footprintMB: main.footprintMB, at: now() };
    _lastSample = sample;
    // One line per STEP sample (not per Poisson sample, which stays silent).
    if (reason === 'rss-step') {
      logger.log(
        `[memory] main rss-step ${prevRssMB} -> ${nowRssMB} MB `
        + `workers heap ${workersTotal.heapUsedMB} MB external ${workersTotal.externalMB} MB `
        + `liveDecoders ${workersTotal.liveDecoders + main.liveDecoders}`,
      );
    }
    return sample;
  }

  // Run an extra sample whenever main RSS stepped >= minStepMB since the
  // last recorded row. Never throws; returns the sample or null when skipped (no prior sample,
  // caller rss unavailable, below threshold, an unrepresentable prior rss, or a sample in flight).
  // The default threshold is 768 MB, not 2048 -- real steps larger than the old default
  // were silently skipped.
  async function sampleIfStep(options = {}) {
    try {
      const opts = options && typeof options === 'object' ? options : {};
      const target = Number(opts.rssMB);
      if (!Number.isFinite(target)) return null;
      if (!_lastMain || !Number.isFinite(Number(_lastMain.rssMB))) return null;
      const threshold = Number.isFinite(Number(opts.minStepMB)) ? Number(opts.minStepMB) : 768;
      if (Math.abs(target - Number(_lastMain.rssMB)) < threshold) return null;
      return await sampleOnce({ reason: 'rss-step', rssMB: target });
    } catch {
      /* expected: a step check runs from the 5 s pressure timer and must never throw into it */
      return null;
    }
  }

  function lastMainRssMB() { return _lastMain ? _lastMain.rssMB : null; }
  function lastMainFootprintMB() { return _lastMain ? _lastMain.footprintMB : null; }
  // The five numbers the [perf-lag] memory line adds from this sampler's
  // last row; all null before the first sample, so a caller never invents a value.
  function lastExtras() {
    if (!_lastSample) {
      return {
        workerHeapMB: null, workerExternalMB: null, workerArrayBuffersMB: null, liveDecoders: null, footprintMB: null,
      };
    }
    const total = _lastSample.workersTotal || {};
    const mainRow = _lastSample.main || {};
    return {
      workerHeapMB: total.heapUsedMB != null ? total.heapUsedMB : null,
      workerExternalMB: total.externalMB != null ? total.externalMB : null,
      workerArrayBuffersMB: total.arrayBuffersMB != null ? total.arrayBuffersMB : null,
      liveDecoders: (Number(total.liveDecoders) || 0) + (Number(mainRow.liveDecoders) || 0),
      footprintMB: mainRow.footprintMB != null ? mainRow.footprintMB : null,
    };
  }

  let timer = null;

  function scheduleNext() {
    if (!enabled) return;
    const delay = computeServerMemoryDelayMs(meanMs, minMs, maxMs, random());
    timer = scheduleTimer(tick, delay);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  async function tick() {
    timer = null;
    try { await sampleOnce(); } catch { /* expected: one failed tick must not stop future Poisson-scheduled ticks */ }
    scheduleNext();
  }

  function start() {
    if (!enabled || timer) return;
    scheduleNext();
  }

  function stop() {
    if (timer) {
      clearTimer(timer);
      timer = null;
    }
  }

  return { start, stop, sampleOnce, sampleIfStep, lastMainRssMB, lastMainFootprintMB, lastExtras };
}

module.exports = {
  createServerMemorySampler,
  computeServerMemoryDelayMs,
  parsePsRssOutput,
  compactLedgerSubset,
};
