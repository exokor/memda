#!/usr/bin/env node
'use strict';

// The relay throughput bench.
//
// node tools/relay-bench.js <origin> [--bytes-n N] [--path /index.html]
//
// GETs <origin><path> N times over a fresh connection each run, and prints ONE JSON object:
//
// {origin, path, bytesN, samples:[{bytes, ms, mbps, ttfbMs}], p50MBps, p90MBps, ttfbP50Ms}
//
// Why it exists: the relay protocol's whole claim is that a single stream is capped at window/RTT
// (256 KiB / ~94 ms ≈ 2.7 MB/s). The bench is how
// "the window moved" is measured rather than argued — run it before and after an edge deploy.
//
// Pure node: https/http + process.argv. No dependencies, no writes, no credentials — it is a
// read-only GET of a public path on an origin the caller names.
//
// MB/s is decimal (bytes / 1e6 / seconds), the unit this bench's own measurements use.

const http = require('node:http');
const https = require('node:https');

// How long one sample may take before the bench gives up on the origin.
const REQUEST_TIMEOUT_MS = 120_000;

function usage() {
  return 'usage: relay-bench.js <origin> [--bytes-n N] [--path /index.html]';
}

/** `--bytes-n 5`, `--bytes-n=5` and `--n 5` are the same option; bare flags take the next arg. */
function parseArgs(argv) {
  const opts = { origin: null, bytesN: 5, path: '/index.html' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--bytes-n' || arg === '--n') {
      opts.bytesN = Number.parseInt(String(argv[i + 1] || ''), 10);
      i += 1;
      continue;
    }
    if (arg.startsWith('--bytes-n=') || arg.startsWith('--n=')) {
      opts.bytesN = Number.parseInt(arg.slice(arg.indexOf('=') + 1), 10);
      continue;
    }
    if (arg === '--path') {
      opts.path = String(argv[i + 1] || '');
      i += 1;
      continue;
    }
    if (arg.startsWith('--path=')) {
      opts.path = arg.slice('--path='.length);
      continue;
    }
    if (arg.startsWith('-')) return { error: `unknown option: ${arg}` };
    if (opts.origin === null) {
      opts.origin = arg;
      continue;
    }
    return { error: `unexpected argument: ${arg}` };
  }
  if (!opts.origin) return { error: 'an origin is required' };
  if (!Number.isInteger(opts.bytesN) || opts.bytesN <= 0) return { error: '--bytes-n must be a positive integer' };
  if (!opts.path || !opts.path.startsWith('/')) return { error: '--path must start with /' };
  let url;
  try {
    url = new URL(opts.origin);
  } catch {
    return { error: `origin is not a URL: ${opts.origin}` };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { error: `origin must be http or https: ${opts.origin}` };
  return { opts, url };
}

/** One GET. Resolves with the byte count, the total time and the time to first byte. */
function fetchOnce(url, path, timeoutMs = REQUEST_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    const started = process.hrtime.bigint();
    let firstByteAt = null;
    let bytes = 0;
    const req = client.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || undefined,
        path,
        method: 'GET',
        // A fresh connection per sample: a pooled one would measure keep-alive, not the window.
        agent: false,
        // A hung origin must not hang the bench for ever. This is the ONLY timer: the signal
        // owns it, so nothing is left behind when the request finishes first.
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          host: url.host,
          // No intermediary cache may answer for the origin.
          'cache-control': 'no-cache',
          connection: 'close',
        },
      },
      (res) => {
        res.on('data', (chunk) => {
          if (firstByteAt === null) firstByteAt = process.hrtime.bigint();
          bytes += chunk.length;
        });
        res.on('end', () => {
          const ended = process.hrtime.bigint();
          const ms = Number(ended - started) / 1e6;
          const ttfbMs = firstByteAt === null ? ms : Number(firstByteAt - started) / 1e6;
          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(new Error(`HTTP ${res.statusCode} from ${url.origin}${path}`));
            return;
          }
          resolve({ bytes, ms, ttfbMs, mbps: ms > 0 ? bytes / 1e6 / (ms / 1000) : 0 });
        });
        res.on('error', reject);
      },
    );
    req.on('error', (err) => {
      // The abort signal surfaces as an AbortError; name the deadline the caller cares about.
      reject(err && err.name === 'AbortError' ? new Error(`request timed out after ${timeoutMs} ms`) : err);
    });
    req.end();
  });
}

/** Nearest-rank percentile over ASCENDING values: exact for small N, and never interpolated. */
function percentile(values, fraction) {
  if (values.length === 0) return null;
  const rank = Math.ceil(fraction * values.length);
  const index = Math.min(values.length - 1, Math.max(0, rank - 1));
  return values[index];
}

async function main(argv) {
  const parsed = parseArgs(argv);
  if (parsed.help) {
    console.log(usage());
    return 0;
  }
  if (parsed.error) {
    console.error(`relay-bench: ${parsed.error}`);
    console.error(usage());
    return 2;
  }
  const { opts, url } = parsed;
  const samples = [];
  for (let i = 0; i < opts.bytesN; i += 1) {
    try {
      samples.push(await fetchOnce(url, opts.path));
    } catch (err) {
      console.error(JSON.stringify({ origin: url.origin, path: opts.path, bytesN: opts.bytesN, error: err.message }, null, 2));
      return 1;
    }
  }
  const mbps = samples.map((s) => s.mbps).sort((a, b) => a - b);
  const ttfbs = samples.map((s) => s.ttfbMs).sort((a, b) => a - b);
  const report = {
    origin: url.origin,
    path: opts.path,
    bytesN: opts.bytesN,
    bytes: samples[0].bytes,
    p50MBps: Number(percentile(mbps, 0.5).toFixed(3)),
    p90MBps: Number(percentile(mbps, 0.9).toFixed(3)),
    ttfbP50Ms: Number(percentile(ttfbs, 0.5).toFixed(1)),
    samples: samples.map((s) => ({
      bytes: s.bytes,
      ms: Number(s.ms.toFixed(1)),
      mbps: Number(s.mbps.toFixed(3)),
      ttfbMs: Number(s.ttfbMs.toFixed(1)),
    })),
  };
  console.log(JSON.stringify(report, null, 2));
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      // REPORT: an unexpected fault still exits non-zero with one line, never a stack trace as the
      // only output — the caller is a shell that reads the JSON above.
      console.error(`relay-bench: ${err && err.message ? err.message : err}`);
      process.exitCode = 1;
    });
}

module.exports = { parseArgs, fetchOnce, percentile };
