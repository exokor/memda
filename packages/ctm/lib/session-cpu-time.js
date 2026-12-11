'use strict';

// Cumulative CPU time over a session's process tree. The resource sampler
// (lib/session-resource-sampler.js) owns the ps read; this module owns the time= parsing and the
// per-session delta bookkeeping so the sampler stays under its file-size ceiling.

// `time=` is each process's cumulative CPU time; the session tree's total is the process-evidence input.
const PS_ARGS = ['-axo', 'pid=,ppid=,pgid=,rss=,pcpu=,time='];

// `ps -o time=` -> ms. Accepts "SS.ss", "MM:SS.ss", "HH:MM:SS[.ss]" and "D-HH:MM:SS[.ss]"; returns 0 (never
// NaN, never throws) for anything else so an older ps degrades to "no process evidence".
function parseCpuTimeMs(raw) {
  const value = String(raw == null ? '' : raw).trim();
  if (!value) return 0;
  let days = 0;
  let rest = value;
  const dayMatch = rest.match(/^(\d+)-(.+)$/);
  if (dayMatch) { days = Number(dayMatch[1]); rest = dayMatch[2]; }
  const parts = rest.split(':');
  if (parts.length > 3 || parts.some(part => !/^\d+(?:\.\d+)?$/.test(part))) return 0;
  let seconds = 0;
  for (const n of parts.map(Number)) seconds = seconds * 60 + n;
  const total = days * 86400 + seconds;
  return Number.isFinite(total) && total >= 0 ? Math.round(total * 1000) : 0;
}

// Mixed into SessionResourceSampler.prototype. State: this._cpuPrev (session id -> { pid, cpuTimeMs, sampledAt }) and
// this.lastCpuSampleAt, both created lazily.
function createCpuSampling({ parseProcessTable, rollupProcessRoots }) {
  return {
    // Per-session delta vs the previous total. Contiguity, not a restamped field: the previous total is only
    // comparable while it belongs to the same agent pid; a changed pid, a first sighting or a shrunk total
    // (a child exited and its time left the tree) re-baselines with delta 0.
    _cpuDeltas(sessions, sampledAt) {
      const prevMap = this._cpuPrev || (this._cpuPrev = new Map());
      const live = new Set();
      for (const item of sessions) {
        live.add(item.id);
        const prev = prevMap.get(item.id);
        const comparable = prev && prev.pid === item.pid && item.cpuTimeMs >= prev.cpuTimeMs;
        item.cpuTimeDeltaMs = comparable ? item.cpuTimeMs - prev.cpuTimeMs : 0;
        item.intervalMs = comparable ? Math.max(0, sampledAt - prev.sampledAt) : 0;
        prevMap.set(item.id, { pid: item.pid, cpuTimeMs: item.cpuTimeMs, sampledAt });
      }
      for (const id of prevMap.keys()) if (!live.has(id)) prevMap.delete(id);
      this.lastCpuSampleAt = sampledAt;
    },

    cpuDue(cadenceMs) { return this.now() - (this.lastCpuSampleAt || 0) >= Math.max(0, Number(cadenceMs) || 0); },

    // The cheap fast-cadence sample: ONE ps and the per-session cpu-time rollup, nothing else (no footprint, no
    // vm_stat, no pressure probe). null while a full sample is in flight or the table is faked (dev/test replay).
    async sampleCpu(sessionRoots = []) {
      if (this.inFlight || this._cpuInFlight) return null;
      if ((this.env.CTM_DEV_INSTANCE === '1' || this.env.NODE_ENV === 'test') && this.env.CTM_RESOURCE_SAMPLE_FAKE === '1') return null;
      this._cpuInFlight = true;
      try {
        const sampledAt = this.now();
        const { stdout } = await this.exec(this.platform === 'darwin' ? '/bin/ps' : 'ps', PS_ARGS, { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 });
        const rows = parseProcessTable(stdout);
        const out = sessionRoots.map(item => {
          const rootPids = Array.isArray(item.cpuPids) ? item.cpuPids : (Array.isArray(item.pids) ? item.pids : [item.pid]);
          const roll = rollupProcessRoots(rows, rootPids);
          return { id: item.id, pid: Number(item.pid || rootPids[0] || 0), cpuTimeMs: roll.cpuTimeMs, procCount: roll.procCount, sampledAt };
        });
        this._cpuDeltas(out, sampledAt);
        return out;
      } finally {
        this._cpuInFlight = false;
      }
    },
  };
}

module.exports = { PS_ARGS, parseCpuTimeMs, createCpuSampling };
