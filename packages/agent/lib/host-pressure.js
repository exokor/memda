'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
const DEFAULT_INTERVAL_MS = 15_000;

function parseMemoryPressure(text) {
  const value = String(text || '').trim();
  if (/^4$/.test(value) || /critical/i.test(value)) return 4;
  if (/^2$/.test(value) || /warn/i.test(value)) return 2;
  if (/^1$/.test(value) || /normal/i.test(value)) return 1;
  const free = value.match(/free percentage:\s*(\d+(?:\.\d+)?)%/i);
  if (!free) return null;
  const pct = Number(free[1]);
  return pct < 10 ? 4 : (pct < 25 ? 2 : 1);
}

function parseSwapUsage(text) {
  const match = String(text || '').match(
    /total\s*=\s*([\d.]+)M\s+used\s*=\s*([\d.]+)M/i,
  );
  if (!match) return { totalBytes: 0, usedBytes: 0, usedPct: null };
  const totalBytes = Math.round(Number(match[1]) * 1024 * 1024);
  const usedBytes = Math.round(Number(match[2]) * 1024 * 1024);
  return {
    totalBytes,
    usedBytes,
    usedPct: totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 10_000) / 100 : null,
  };
}

function parsePageouts(text) {
  const match = String(text || '').match(/Pages pageouts:\s*([\d,]+)\./i);
  return match ? Number(match[1].replace(/,/g, '')) : null;
}

// vm_stat's cumulative "Swapouts:" count (distinct from "Pageouts:") — telemetry only
// Parsed from the same vm_stat output as parsePageouts. "Swapouts: 1234567." → 1234567.
function parseSwapouts(text) {
  const match = String(text || '').match(/Swapouts:\s*([\d,]+)\./i);
  return match ? Number(match[1].replace(/,/g, '')) : null;
}

// Why swap used/total is NOT a pressure signal on macOS: swap files are
// 1 GiB chunks allocated on demand and never shrunk, so `total` is a since-boot high-water mark
// and the ratio reads ~100% on any machine that has ever swapped — even with 0 swapouts/s.
// `swapUsedPct` is still accepted (callers pass it) but IGNORED; the kernel's memorystatus level
// and the sustained pageout streak are the real inputs.
function classifyHostPressure({
  kernelLevel = null,
  swapUsedPct = null,
  pageoutSustainedSamples = 0,
} = {}) {
  if (Number(kernelLevel) === 4) return 'critical';
  if (
    Number(kernelLevel) === 2
    || Number(pageoutSustainedSamples) >= 6
  ) return 'hard';
  if (Number(pageoutSustainedSamples) >= 3) return 'soft';
  return 'ok';
}

class HostPressureSampler {
  constructor({
    intervalMs = DEFAULT_INTERVAL_MS,
    exec = execFileAsync,
    now = Date.now,
    platform = process.platform,
    env = process.env,
    logger = console,
  } = {}) {
    this.intervalMs = Math.max(1_000, Number(intervalMs) || DEFAULT_INTERVAL_MS);
    this.exec = exec;
    this.now = now;
    this.platform = platform;
    this.env = env;
    this.logger = logger;
    this.lastPageouts = null;
    this.lastSwapouts = null;
    this.lastSampleAt = 0;
    this.pageoutSustainedSamples = 0;
    this.inFlight = null;
    this.timer = null;
    this.warned = false;
    this.snapshot = {
      level: 'ok',
      kernelLevel: null,
      swapUsedPct: null,
      swapUsedBytes: null,
      swapTotalBytes: null,
      swapouts: null,
      swapoutsDelta: null,
      pageoutSustainedSamples: 0,
      sampledAt: 0,
    };
  }

  getHostPressure() {
    return { ...this.snapshot };
  }

  async sample() {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this._sample().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  async _sample() {
    const sampledAt = this.now();
    if (
      this.env.MEMDA_GOVERNOR_HOST_PRESSURE === '0'
      || this.platform !== 'darwin'
    ) {
      this.snapshot = {
        level: 'ok',
        kernelLevel: null,
        swapUsedPct: null,
        swapUsedBytes: null,
        swapTotalBytes: null,
        swapouts: null,
        swapoutsDelta: null,
        pageoutSustainedSamples: 0,
        sampledAt,
      };
      return this.getHostPressure();
    }

    let kernelLevel = null;
    try {
      const result = await this.exec(
        '/usr/sbin/sysctl',
        ['-n', 'kern.memorystatus_vm_pressure_level'],
        { timeout: 3_000, maxBuffer: 64 * 1024 },
      );
      kernelLevel = parseMemoryPressure(result.stdout);
    } catch (error) {
      try {
        const result = await this.exec(
          '/usr/bin/memory_pressure',
          ['-Q'],
          { timeout: 3_000, maxBuffer: 64 * 1024 },
        );
        kernelLevel = parseMemoryPressure(result.stdout);
      } catch (fallbackError) {
        if (!this.warned) {
          this.warned = true;
          this.logger.warn?.(
            `[resource-governor] host pressure sampling unavailable: ${fallbackError.message || error.message}`,
          );
        }
      }
    }

    let swap = { totalBytes: 0, usedBytes: 0, usedPct: null };
    try {
      const result = await this.exec(
        '/usr/sbin/sysctl',
        ['-n', 'vm.swapusage'],
        { timeout: 3_000, maxBuffer: 64 * 1024 },
      );
      swap = parseSwapUsage(result.stdout);
    } catch (error) {
      if (!this.warned) {
        this.warned = true;
        this.logger.warn?.(`[resource-governor] swap sampling unavailable: ${error.message}`);
      }
    }

    let pageouts = null;
    let swapouts = null;
    try {
      const result = await this.exec(
        '/usr/bin/vm_stat',
        [],
        { timeout: 3_000, maxBuffer: 256 * 1024 },
      );
      pageouts = parsePageouts(result.stdout);
      swapouts = parseSwapouts(result.stdout);
    } catch (error) {
      if (!this.warned) {
        this.warned = true;
        this.logger.warn?.(`[resource-governor] pageout sampling unavailable: ${error.message}`);
      }
    }
    const pageoutsGrowing = (
      pageouts != null
      && this.lastPageouts != null
      && pageouts > this.lastPageouts
      && sampledAt > this.lastSampleAt
    );
    this.pageoutSustainedSamples = pageoutsGrowing
      ? this.pageoutSustainedSamples + 1
      : 0;
    this.lastPageouts = pageouts;
    const swapoutsDelta = (
      swapouts != null
      && this.lastSwapouts != null
      && sampledAt > this.lastSampleAt
    ) ? swapouts - this.lastSwapouts : null;
    this.lastSwapouts = swapouts;
    this.lastSampleAt = sampledAt;

    const snapshot = {
      kernelLevel,
      swapUsedPct: swap.usedPct,
      swapUsedBytes: swap.usedBytes,
      swapTotalBytes: swap.totalBytes,
      swapouts,
      swapoutsDelta,
      pageoutSustainedSamples: this.pageoutSustainedSamples,
      sampledAt,
    };
    this.snapshot = {
      ...snapshot,
      level: classifyHostPressure(snapshot),
    };
    return this.getHostPressure();
  }

  start() {
    if (this.timer || this.env.MEMDA_GOVERNOR_HOST_PRESSURE === '0') return this;
    const refresh = () => {
      this.sample().catch((error) => {
        if (!this.warned) {
          this.warned = true;
          this.logger.warn?.(`[resource-governor] host pressure refresh failed: ${error.message}`);
        }
      });
    };
    setImmediate(refresh);
    this.timer = setInterval(refresh, this.intervalMs);
    this.timer.unref?.();
    return this;
  }

  close() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

let shared = null;
function getHostPressureSampler(options = {}) {
  if (!shared) shared = new HostPressureSampler(options).start();
  return shared;
}

function resetHostPressureSamplerForTests() {
  shared?.close();
  shared = null;
}

module.exports = {
  DEFAULT_INTERVAL_MS,
  HostPressureSampler,
  classifyHostPressure,
  getHostPressureSampler,
  parseMemoryPressure,
  parsePageouts,
  parseSwapouts,
  parseSwapUsage,
  resetHostPressureSamplerForTests,
};
