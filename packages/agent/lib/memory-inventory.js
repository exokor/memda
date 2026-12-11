'use strict';

const { execFile } = require('node:child_process');

const caches = new Map();
const pressure = { runs: 0, cleared: 0, last_at: null, last_reason: null };
const EMPTY_RUNTIME_BRIDGE = Object.freeze({ getStatus: null, applyPressure: null });
let runtimeWorkerPoolBridge = EMPTY_RUNTIME_BRIDGE;

function configureRuntimeWorkerPoolBridge(bridge = {}) {
  const next = {
    getStatus: typeof bridge.getStatus === 'function' ? bridge.getStatus : null,
    applyPressure: typeof bridge.applyPressure === 'function' ? bridge.applyPressure : null,
  };
  const previous = runtimeWorkerPoolBridge;
  runtimeWorkerPoolBridge = next;
  return () => {
    if (runtimeWorkerPoolBridge === next) runtimeWorkerPoolBridge = previous;
  };
}

function estimateBytes(value, seen = new Set(), depth = 0) {
  if (value == null) return 0;
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8');
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return 8;
  if (Buffer.isBuffer(value)) return value.byteLength;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  if (value instanceof ArrayBuffer) return value.byteLength;
  if (typeof value !== 'object' || depth >= 8 || seen.has(value)) return 0;
  seen.add(value);
  let bytes = 32;
  if (value instanceof Map) {
    for (const [key, item] of value) bytes += estimateBytes(key, seen, depth + 1) + estimateBytes(item, seen, depth + 1) + 24;
  } else if (value instanceof Set) {
    for (const item of value) bytes += estimateBytes(item, seen, depth + 1) + 16;
  } else if (Array.isArray(value)) {
    for (const item of value) bytes += estimateBytes(item, seen, depth + 1) + 8;
  } else {
    for (const [key, item] of Object.entries(value)) bytes += Buffer.byteLength(key, 'utf8') + estimateBytes(item, seen, depth + 1);
  }
  return bytes;
}

function registerCache(name, descriptor = {}) {
  const normalized = String(name || '').trim();
  if (!normalized) throw new Error('memory inventory cache name is required');
  if (typeof descriptor.getStats !== 'function') throw new Error(`memory inventory cache ${normalized} requires getStats`);
  const owner = String(descriptor.owner || '').trim();
  if (!owner) throw new Error(`memory inventory cache ${normalized} requires owner`);
  const maxBytes = Number(descriptor.maxBytes);
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) throw new Error(`memory inventory cache ${normalized} requires positive maxBytes`);
  const pressurePolicy = String(descriptor.pressurePolicy || 'retain');
  if (!['clear', 'retain'].includes(pressurePolicy)) throw new Error(`memory inventory cache ${normalized} has invalid pressurePolicy`);
  if (pressurePolicy === 'clear' && typeof descriptor.clear !== 'function') {
    throw new Error(`memory inventory cache ${normalized} requires clear for pressurePolicy=clear`);
  }
  const registered = {
    owner,
    maxBytes,
    pressurePolicy,
    getStats: descriptor.getStats,
    clear: typeof descriptor.clear === 'function' ? descriptor.clear : null,
  };
  caches.set(normalized, registered);
  return () => {
    if (caches.get(normalized) === registered) caches.delete(normalized);
  };
}

function snapshot(options = {}) {
  const entries = [];
  for (const [name, descriptor] of caches) {
    try {
      const stats = descriptor.getStats() || {};
      entries.push({
        name,
        owner: descriptor.owner,
        current_bytes: Math.max(0, Number(stats.currentBytes ?? stats.current_bytes) || 0),
        max_bytes: Math.max(0, Number(stats.maxBytes ?? stats.max_bytes ?? descriptor.maxBytes) || 0),
        entries: Math.max(0, Number(stats.entries) || 0),
        hits: Math.max(0, Number(stats.hits) || 0),
        misses: Math.max(0, Number(stats.misses) || 0),
        evictions: Math.max(0, Number(stats.evictions) || 0),
        pressure_policy: descriptor.pressurePolicy,
      });
    } catch (error) {
      entries.push({ name, owner: descriptor.owner, error: String(error?.message || error).slice(0, 160) });
    }
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const result = {
    generated_at: new Date().toISOString(),
    cache_count: entries.length,
    current_bytes: entries.reduce((sum, entry) => sum + (Number(entry.current_bytes) || 0), 0),
    max_bytes: entries.reduce((sum, entry) => sum + (Number(entry.max_bytes) || 0), 0),
    pressure: { ...pressure },
    caches: entries,
  };
  if (options.compact === true) delete result.caches;
  return result;
}

function snapshotWithProcesses() {
  const main = snapshot();
  const processes = [{ role: process.env.MEMDA_PROCESS_ROLE || 'memda-daemon', pid: process.pid, inventory: main }];
  const add = (role, status) => {
    const inventory = status?.memoryInventory;
    if (!inventory || !Array.isArray(inventory.caches)) return;
    processes.push({ role, pid: status.pid || null, inventory });
  };
  try {
    add('brain-owner', require('./brain-owner-worker-client').getSharedBrainOwnerClient()?.getStatus?.());
  } catch {
    /* expected: brain-owner-worker-client require/getStatus throws in a process that never
       hosts the brain owner (CLI, tests, child workers); the snapshot simply omits the
       'brain-owner' entry from processes[] and its bytes from process_current_bytes */
  }
  try {
    const query = require('./brain-read-pool-client').getSharedBrainReadPoolClient()?.getStatus?.();
    for (const worker of query?.workers || []) add(`brain-query:${worker.latencyClass || worker.index}`, worker);
  } catch {
    /* expected: brain-read-pool-client getStatus throws before the read pool is constructed
       (this inventory is reachable from boot diagnostics); no 'brain-query:*' entries appear */
  }
  try {
    const runtime = runtimeWorkerPoolBridge.getStatus?.() || {};
    for (const worker of runtime?.workers || []) add(`runtime:${worker.role || worker.index || 'worker'}`, worker);
    for (const [key, status] of Object.entries(runtime?.dbProcesses || {})) add(`runtime:db-process:${key}`, status);
    add('runtime:tool-process', runtime?.toolProcess);
  } catch {
    /* expected: runtime-worker-pool status read — throws before the pool is constructed
       (this inventory can run earlier in boot); no 'runtime:*' entries appear */
  }
  try {
    add('telemetry', require('./telemetry-process-client').getTelemetryProcessClient().getStatus());
  } catch {
    /* expected: the telemetry child process is optional and getStatus throws when it was
       never spawned (telemetry disabled, or a non-daemon process); no 'telemetry' entry appears */
  }
  const cachesByProcess = processes.flatMap(({ role, pid, inventory }) => (
    (inventory.caches || []).map(cache => ({ ...cache, process_role: role, pid }))
  ));
  return {
    ...main,
    process_count: processes.length,
    process_current_bytes: processes.reduce((sum, item) => sum + (Number(item.inventory.current_bytes) || 0), 0),
    process_max_bytes: processes.reduce((sum, item) => sum + (Number(item.inventory.max_bytes) || 0), 0),
    processes,
    caches_by_process: cachesByProcess,
  };
}

// pgrep/ps-based
// pid discovery already exists (lib/runtime-process-inventory.js) but never fed rssMB
// into this inventory -- "the pragma win is invisible to its own inventory". One `ps`
// spawn covers every process in a single snapshotWithProcesses() call (never one per
// process). Tolerant of pids that have already exited: unmatched pids simply keep
// rssMB: null rather than throwing. No footprint mechanism exists in memda (the
// vmmap-based one lives only in packages/ctm/lib/session-resource-sampler.js) --
// physFootprintMB is intentionally omitted here rather than faked.
function _samplePidsRssMB(pids, execFn = execFile) {
  const list = Array.from(new Set((pids || []).map(Number).filter((pid) => Number.isInteger(pid) && pid > 0)));
  if (!list.length) return Promise.resolve(new Map());
  return new Promise((resolve) => {
    execFn('ps', ['-o', 'pid=,rss=', '-p', list.join(',')], { timeout: 2000 }, (error, stdout) => {
      const map = new Map();
      if (!error) {
        for (const line of String(stdout || '').split(/\r?\n/)) {
          const match = line.trim().match(/^(\d+)\s+(\d+)$/);
          if (!match) continue;
          map.set(Number(match[1]), Math.round((Number(match[2]) / 1024) * 10) / 10);
        }
      }
      resolve(map);
    });
  });
}

// Async sibling of snapshotWithProcesses(): identical shape, plus `rssMB` on every
// processes[] entry. Kept separate (rather than making snapshotWithProcesses async)
// so the existing synchronous callers/tests are untouched; the diagnostics endpoint
// (api-memda.js /api/memda/diagnostics/memory) uses this one.
async function snapshotWithProcessRss(options = {}) {
  const base = snapshotWithProcesses();
  const execFn = options.execFn || execFile;
  const rssByPid = await _samplePidsRssMB(base.processes.map((p) => p.pid), execFn);
  const processes = base.processes.map((p) => ({
    ...p,
    rssMB: Number.isInteger(p.pid) && rssByPid.has(p.pid) ? rssByPid.get(p.pid) : null,
  }));
  return { ...base, processes };
}

function applyPressure(reason = 'rss') {
  pressure.runs += 1;
  pressure.last_at = new Date().toISOString();
  pressure.last_reason = String(reason || 'rss').slice(0, 80);
  for (const descriptor of caches.values()) {
    if (!descriptor.clear || descriptor.pressurePolicy === 'retain') continue;
    try {
      descriptor.clear();
      pressure.cleared += 1;
    } catch {
      /* expected: a registrant's own clear() throws (e.g. it evicts against a DB handle that
         has since closed); pressure relief must still reach the remaining caches, so this one
         is skipped and the caller sees it missing from pressure.cleared */
    }
  }
  return snapshot();
}

async function propagatePressure(reason = 'rss-hard') {
  const operations = [];
  try {
    const owner = require('./brain-owner-worker-client').getSharedBrainOwnerClient();
    if (owner?.getStatus?.().ready) operations.push(owner.applyMemoryPressure(reason));
  } catch {
    /* expected: no brain-owner worker in this process — getSharedBrainOwnerClient/getStatus
       throws; there is no owner to relieve, so no operation is queued and the returned
       allSettled array is simply one entry shorter */
  }
  try {
    const query = require('./brain-read-pool-client').getSharedBrainReadPoolClient();
    if (query) operations.push(query.applyMemoryPressure(reason));
  } catch {
    /* expected: the read pool was never constructed in this process, so the client accessor
       throws; nothing to relieve and the returned allSettled array is one entry shorter */
  }
  try {
    if (runtimeWorkerPoolBridge.applyPressure) {
      operations.push(runtimeWorkerPoolBridge.applyPressure(reason));
    }
  } catch {
    /* expected: runtime worker pool not constructed (pressure can fire during boot); no
       runtime relief is queued and the returned allSettled array is one entry shorter */
  }
  return Promise.allSettled(operations);
}

function resetForTests() {
  caches.clear();
  pressure.runs = 0;
  pressure.cleared = 0;
  pressure.last_at = null;
  pressure.last_reason = null;
}

module.exports = {
  applyPressure,
  configureRuntimeWorkerPoolBridge,
  estimateBytes,
  propagatePressure,
  registerCache,
  resetForTests,
  snapshot,
  snapshotWithProcesses,
  snapshotWithProcessRss,
};
