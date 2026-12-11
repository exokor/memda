'use strict';

// A bounded-memory assertion
// must measure the metric macOS actually charges -- phys_footprint -- instead of resident_size, which
// counts freed/reusable pages and diverges by hundreds of MiB for the same 3 GiB stream
// (798-868 MiB RSS vs 175-198 MiB footprint, measured on macOS 15.6, node v25.2.1). Every other
// platform keeps process.memoryUsage().rss.
//
// Darwin samples `/<bin> --noCategories -j <tmpfile> -p <pid>` (the flag shape verified against
// /usr/bin/footprint: unit 'byte', 'bytes per unit' 1, processes[].footprint in bytes) and
// parses it with parseFootprintJson from lib/session-resource-sampler.js -- no second parser here.
// A sample that cannot be parsed is a HARD failure: it never degrades into an RSS reading.

const { execFile, spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { parseFootprintJson } = require('../../lib/session-resource-sampler');

const MIB = 1 << 20;
const DEFAULT_FOOTPRINT_BIN = '/usr/bin/footprint';

// One `footprint --noCategories -j <file> -p <pid>` run. Resolves the sample in BYTES rounded to the
// parser's 2-dp-MiB resolution, or null for any failed sample (spawn error, non-zero exit, unreadable
// temp file, unparseable JSON, pid absent). Never rejects: callers fold null into "footprint
// unavailable" rather than falling back to RSS.
function runFootprint(bin, pid, file) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, ['--noCategories', '-j', file, '-p', String(pid)], { stdio: 'ignore' });
    } catch {
      resolve(null); /* expected: a binary that cannot be spawned at all is a failed sample */
      return;
    }
    child.on('error', () => resolve(null)); /* expected: async spawn failure (missing/denied) is a failed sample */
    child.on('close', (code) => {
      if (code !== 0) {
        resolve(null); /* expected: non-zero exit leaves no parseable document */
        return;
      }
      let text;
      try {
        text = fs.readFileSync(file, 'utf8');
      } catch {
        resolve(null); /* expected: unreadable temp file is a failed sample */
        return;
      }
      const mb = parseFootprintJson(text).get(pid);
      resolve(Number.isFinite(mb) ? Math.round(mb * MIB) : null);
    });
  });
}

/** Peak-growth sampler for a bounded-memory assertion.
 *  Darwin: phys_footprint of process.pid via `/<footprintBin> --noCategories -j <tmpfile> -p <pid>`,
 *          parsed by parseFootprintJson (lib/session-resource-sampler.js:109). One spawn in flight at a time.
 *  Other platforms: process.memoryUsage().rss.
 *  @param {{ intervalMs?: number, platform?: string, footprintBin?: string }} [opts]  interval default 250 (Darwin), 50 (other)
 *  @returns {{ metric: 'phys_footprint'|'rss', intervalMs: number, start(): Promise<void>, stop(): Promise<{ baselineBytes:number, peakBytes:number, growthBytes:number, samples:number }> }}
 *  stop() rejects with Error('footprint unavailable') when a Darwin sample could not be parsed,
 *  or when samples === 0. */
function createPeakMemorySampler(opts = {}) {
  const platform = opts.platform || process.platform;
  const isDarwin = platform === 'darwin';
  const metric = isDarwin ? 'phys_footprint' : 'rss';
  const intervalMs = Number.isFinite(opts.intervalMs) ? Number(opts.intervalMs) : (isDarwin ? 250 : 50);
  const footprintBin = opts.footprintBin || DEFAULT_FOOTPRINT_BIN;

  let timer = null;
  let tmpDir = null;
  let chain = Promise.resolve(); // serializes samples: at most one footprint spawn in flight
  let stopped = false;
  let failedSample = false;
  let samples = 0;
  let baselineBytes = null;
  let peakBytes = null;

  function tempDir() {
    if (tmpDir === null) tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-footprint-sample-'));
    return tmpDir;
  }

  function sampleRss() {
    samples += 1;
    return process.memoryUsage().rss;
  }

  async function sample() {
    if (!isDarwin) return sampleRss();
    const file = path.join(tempDir(), `footprint-${process.pid}-${crypto.randomUUID()}.json`);
    let bytes = null;
    try {
      bytes = await runFootprint(footprintBin, process.pid, file);
    } finally {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        /* expected: a temp-cleanup failure must not mask the sample outcome */
      }
    }
    if (bytes === null) {
      failedSample = true;
      return null;
    }
    samples += 1;
    return bytes;
  }

  function record(bytes) {
    if (bytes === null) return;
    if (baselineBytes === null) {
      baselineBytes = bytes;
      peakBytes = bytes;
      return;
    }
    peakBytes = Math.max(peakBytes, bytes);
  }

  function schedule() {
    chain = chain
      .then(async () => {
        if (stopped) return;
        record(await sample());
      })
      .catch(() => {
        /* expected: sample() is resolve-only; a rejection here must not stall the sampling chain */
      });
  }

  return {
    metric,
    intervalMs,
    async start() {
      stopped = false;
      schedule();
      await chain; // the baseline sample is taken (and awaited) before the caller measures anything else
      timer = setInterval(schedule, intervalMs);
      if (typeof timer.unref === 'function') timer.unref();
    },
    async stop() {
      stopped = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      await chain; // let an in-flight spawn finish before the final sample
      record(await sample());
      if (tmpDir !== null) {
        try {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch {
          /* expected: temp-dir cleanup failure must not change the measurement */
        }
        tmpDir = null;
      }
      if (failedSample || samples === 0) throw new Error('footprint unavailable');
      return { baselineBytes, peakBytes, growthBytes: peakBytes - baselineBytes, samples };
    },
  };
}

// The allocation-growth probe, measured in a FRESH child process. Inside a long-lived test bundle an earlier member can leave a
// freed large block in the allocator's cache whose dirty pages phys_footprint still charges; the Buffer
// then reuses them and the growth reads zero when the file is bundled with an earlier member -- the same
// file run alone measures the full growth. A fresh process has no such cache.
function measureInFreshProcess(bytes, opts) {
  const script = `
    const crypto = require('node:crypto');
    const { createPeakMemorySampler } = require(${JSON.stringify(__filename)});
    (async () => {
      const sampler = createPeakMemorySampler(${JSON.stringify(opts)});
      await sampler.start();
      const held = Buffer.alloc(${bytes});
      crypto.randomFillSync(held);
      const probe = held[0];
      const result = await sampler.stop();
      if (held[0] !== probe) throw new Error('the sampled allocation must still be live when stop() resolves');
      process.stdout.write(JSON.stringify({ metric: sampler.metric, ...result }));
    })().catch((e) => { process.stderr.write(String(e && e.stack || e)); process.exit(1); });`;
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ['-e', script], { timeout: 60000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`fresh-process measurement failed: ${err.message}\n${stderr}`));
      else resolve(JSON.parse(stdout));
    });
  });
}

module.exports = { createPeakMemorySampler, measureInFreshProcess };
