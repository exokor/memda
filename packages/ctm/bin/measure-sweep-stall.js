#!/usr/bin/env node
'use strict';

// Measures whether the
// resource sweep (lib/session-resource-sampler.js's per-session `vmmap --summary <pid>` spawn
// default 60s cadence -- server.js's `_sessionResourceSampler`) correlates with a measurable
// main-loop stall on a DEV instance: a child process hits a trivial HTTP endpoint
// (GET /api/health) at 50ms cadence for the whole run (isolated in its own process so the
// sampling loop's own timing is never itself subject to the main-loop contention it's
// measuring), while the parent polls `ps` for `vmmap` children of the dev server's pid and
// records their alive windows. Report: request-latency p50/p99 overall vs during
// vmmap-alive windows. No change to the resource sampler itself here -- read-only
// measurement.
//
// DEV-INSTANCE ONLY (same refusal convention as the other bin/verify-*.js scripts).
//
// Usage:
//   node bin/measure-sweep-stall.js <devBaseUrl> --pid <devServerPid> [--duration-ms N] [--endpoint /api/health]
//   node bin/measure-sweep-stall.js --child <baseUrl> <durationMs> <endpoint>   (internal, do not call directly)

const { execFile, fork } = require('node:child_process');

const FORBIDDEN_PORTS = new Set(['3456', '3457', '3458']);

// ---------------------------------------------------------------------------------------------
// Child mode: an isolated sampling loop. Fires GET requests back-to-back as fast as the 50ms
// cadence allows (never overlapping two in-flight requests, so a slow response naturally spaces
// out the next attempt rather than piling up) and records each round-trip latency with its
// start timestamp. Reports the full sample array to the parent via IPC once, at the end.
// ---------------------------------------------------------------------------------------------
async function runChild() {
  const [, , , baseUrl, durationMsStr, endpoint] = process.argv;
  const durationMs = Number(durationMsStr);
  const deadline = Date.now() + durationMs;
  const samples = [];
  const url = `${baseUrl}${endpoint}`;
  while (Date.now() < deadline) {
    const t0 = Date.now();
    try {
      // A hung dev server must never wedge this sampler forever (that IS the failure mode this
      // script exists to measure) -- bound every request with an AbortController so one stalled
      // request becomes a recorded timeout sample instead of an infinite await.
      const controller = new AbortController();
      const abortTimer = setTimeout(() => controller.abort(), 5000);
      try {
        // eslint-disable-next-line no-await-in-loop
        await fetch(url, { method: 'GET', signal: controller.signal });
        samples.push({ ts: t0, latencyMs: Date.now() - t0, ok: true });
      } finally {
        clearTimeout(abortTimer);
      }
    } catch (error) {
      samples.push({ ts: t0, latencyMs: Date.now() - t0, ok: false, error: String(error && error.message || error) });
    }
    const elapsed = Date.now() - t0;
    const waitMs = Math.max(0, 50 - elapsed);
    if (waitMs > 0) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
  process.send({ samples });
  process.exit(0);
}

if (process.argv[2] === '--child') {
  runChild();
} else {
  // FIX: main() was invoked bare -- a watchdog rejection propagated out of
  // main() uncaught, which in this Node runtime left the process alive (no crash-on-uncaught
  // here) while the pollLoop's `while (polling)` floating IIFE kept re-running `ps` every 500ms
  // forever, since the `polling = false` line after the await was skipped by the rejection.
  // .catch() here guarantees main()'s rejection is observed and the process actually exits.
  main().catch((error) => {
    console.error('[measure] FATAL:', error && error.stack || error);
    process.exitCode = 1;
  });
}

// ---------------------------------------------------------------------------------------------
// Parent: forks the child sampler, polls `ps` for vmmap children of the target pid, correlates.
// ---------------------------------------------------------------------------------------------

function parseArgs(argv) {
  const baseUrl = argv[2];
  if (!baseUrl || baseUrl.startsWith('--')) {
    console.error('usage: measure-sweep-stall.js <devBaseUrl> --pid <devServerPid> [--duration-ms N] [--endpoint /api/health]');
    process.exit(2);
  }
  let pid = null;
  let durationMs = 600_000; // >=10 min per the brief
  let endpoint = '/api/health';
  for (let i = 3; i < argv.length; i += 1) {
    if (argv[i] === '--pid') pid = Number(argv[++i]);
    else if (argv[i] === '--duration-ms') durationMs = Number(argv[++i]) || durationMs;
    else if (argv[i] === '--endpoint') endpoint = argv[++i];
  }
  if (!pid || !Number.isFinite(pid)) {
    console.error('FATAL: --pid <devServerPid> is required (the dev CTM server\'s own pid, so vmmap children can be matched by ppid).');
    process.exit(2);
  }
  return { baseUrl, pid, durationMs, endpoint };
}

function assertNotPrimaryUrl(baseUrl) {
  let u;
  try {
    u = new URL(baseUrl);
  } catch {
    console.error(`FATAL: "${baseUrl}" is not a valid URL.`);
    process.exit(2);
  }
  if (!u.port && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) {
    console.error(`FATAL: refusing to run against "${baseUrl}" -- no port given for a loopback host looks like the primary's origin.`);
    process.exit(1);
  }
  if (FORBIDDEN_PORTS.has(u.port)) {
    console.error(`FATAL: refusing to run against port ${u.port} -- that is the primary CTM/Memda port.`);
    process.exit(1);
  }
}

function psSnapshot() {
  return new Promise((resolve) => {
    execFile('ps', ['-Ao', 'pid,ppid,comm'], { maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      if (error) { resolve([]); return; }
      const rows = stdout.split('\n').slice(1).map((line) => {
        const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
        if (!m) return null;
        return { pid: Number(m[1]), ppid: Number(m[2]), comm: m[3].trim() };
      }).filter(Boolean);
      resolve(rows);
    });
  });
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

function summarize(latencies) {
  const sorted = [...latencies].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50: percentile(sorted, 50),
    p99: percentile(sorted, 99),
    max: sorted.length ? sorted[sorted.length - 1] : null,
  };
}

async function main() {
  const { baseUrl, pid, durationMs, endpoint } = parseArgs(process.argv);
  // BELT-AND-BRACES HARD-EXIT WATCHDOG (second pass): registered FIRST thing in
  // main(), independent of every other promise/try/finally in this file -- no logic bug anywhere
  // else in this script (the pollLoop/child-message race included) can ever hold the process
  // alive past durationMs + 30s again. `.unref()` so this timer itself never keeps a HEALTHY,
  // on-schedule exit alive one tick longer than it needs to.
  setTimeout(() => {
    console.error('[measure] hard-exit watchdog fired: still running 30s past durationMs -- forcing exit(3)');
    process.exit(3);
  }, durationMs + 30_000).unref();
  assertNotPrimaryUrl(baseUrl);
  console.log(`[measure] baseUrl=${baseUrl} pid=${pid} durationMs=${durationMs} endpoint=${endpoint}`);

  // Poll ps every 500ms for the whole run, recording [start,end] windows during which >=1 vmmap
  // process with ppid === pid is alive.
  const vmmapWindows = [];
  let openWindow = null;
  const pollIntervalMs = 500;
  let polling = true;
  const startedAt = Date.now();

  const pollLoop = (async () => {
    while (polling) {
      // eslint-disable-next-line no-await-in-loop
      const rows = await psSnapshot();
      const alive = rows.some((r) => r.ppid === pid && r.comm.includes('vmmap'));
      const now = Date.now();
      if (alive && !openWindow) {
        openWindow = { start: now, end: now };
        vmmapWindows.push(openWindow);
        console.log(`[measure] vmmap child appeared at t+${now - startedAt}ms (ppid=${pid})`);
      } else if (alive && openWindow) {
        openWindow.end = now;
      } else if (!alive && openWindow) {
        console.log(`[measure] vmmap child gone at t+${now - startedAt}ms (window ${openWindow.end - openWindow.start}ms)`);
        openWindow = null;
      }
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
  })();

  const child = fork(__filename, ['--child', baseUrl, String(durationMs), endpoint], { stdio: 'inherit' });
  // Watchdog: the child bounds each individual request (5s AbortController, see runChild), so it
  // should never run past durationMs by more than a few seconds. A generous 60s grace catches any
  // other unforeseen hang without ever letting this script block a caller's terminal forever again
  // (an earlier version of this script had no such bound and could run unbounded).
  // FIX: `polling = false; await pollLoop;` must run on every exit path from this
  // await. It used to sit AFTER the await, unprotected: a watchdog rejection skipped
  // straight past it, leaving the pollLoop's floating IIFE re-running `ps` every 500ms
  // forever with no other stop mechanism. try/finally guarantees `polling = false`
  // (and draining pollLoop) runs on EVERY exit path, success or rejection alike.
  let childResult;
  try {
    childResult = await new Promise((resolve, reject) => {
      const watchdog = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`sampler child watchdog fired: still running ${durationMs + 60_000}ms after start`));
      }, durationMs + 60_000);
      child.on('message', (msg) => { clearTimeout(watchdog); resolve(msg); });
      child.on('exit', (code) => {
        clearTimeout(watchdog);
        if (code !== 0) reject(new Error(`sampler child exited with code ${code}`));
      });
      child.on('error', (error) => { clearTimeout(watchdog); reject(error); });
    });
  } finally {
    polling = false;
    await pollLoop;
  }

  const samples = childResult.samples || [];
  const okSamples = samples.filter((s) => s.ok);
  const failCount = samples.length - okSamples.length;

  // GRACE_MS: a request that started shortly after a vmmap window closed can still be measuring
  // the tail of that stall (the sampler's own bookkeeping/GC after the child exits), so extend
  // each window by a small grace period on the trailing edge only.
  const GRACE_MS = 250;
  function duringVmmap(ts) {
    return vmmapWindows.some((w) => ts >= w.start && ts <= w.end + GRACE_MS);
  }

  const overallLatencies = okSamples.map((s) => s.latencyMs);
  const duringLatencies = okSamples.filter((s) => duringVmmap(s.ts)).map((s) => s.latencyMs);
  const outsideLatencies = okSamples.filter((s) => !duringVmmap(s.ts)).map((s) => s.latencyMs);

  const overall = summarize(overallLatencies);
  const during = summarize(duringLatencies);
  const outside = summarize(outsideLatencies);

  console.log('\n=== request-latency p50/p99 overall vs during vmmap-alive windows ===');
  console.log(`samples: total=${samples.length} ok=${okSamples.length} failed=${failCount}`);
  console.log(`vmmap windows observed: ${vmmapWindows.length}`);
  for (const w of vmmapWindows) {
    console.log(`  window: t+${w.start - startedAt}ms .. t+${w.end - startedAt}ms (${w.end - w.start}ms)`);
  }
  console.log('\n| segment            | n      | p50 (ms) | p99 (ms) | max (ms) |');
  console.log('|---------------------|--------|----------|----------|----------|');
  const row = (label, s) => console.log(
    `| ${label.padEnd(19)} | ${String(s.count).padEnd(6)} | ${String(s.p50).padEnd(8)} | ${String(s.p99).padEnd(8)} | ${String(s.max).padEnd(8)} |`,
  );
  row('overall', overall);
  row('during vmmap-alive', during);
  row('outside vmmap-alive', outside);

  console.log('\n=== raw JSON ===');
  console.log(JSON.stringify({ overall, during, outside, vmmapWindows, failCount, sampleCount: samples.length }, null, 2));
}
