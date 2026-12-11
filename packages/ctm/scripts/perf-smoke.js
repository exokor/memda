#!/usr/bin/env node
'use strict';

const PRIMARY_PORTS = new Set(['3456', '3457']);
const DEFAULT_IDLE_MS = 60_000;
const DEFAULT_STORM_MS = 10_000;
const DEFAULT_CONCURRENCY = 8;
const P99_BLOCK_BUDGET_MS = 120;
const MAX_BLOCK_BUDGET_MS = 250;
const CODEX_CLASSIFY_SEGMENT_BUDGET_MS = 50;
const CODEX_BURST_BYTES = 2 * 1024 * 1024;
const CODEX_BURST_FRAME_BYTES = 128 * 1024;

function usage() {
  return 'Usage: npm run perf-smoke -- --url http://127.0.0.1:<non-primary-port> [--idle-ms 60000] [--storm-ms 10000] [--concurrency 8] [--synthetic-block-ms 300]';
}

function parseNonNegativeInteger(value, flag) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) throw new Error(`${flag} must be a non-negative integer`);
  return number;
}

function parseArgs(argv) {
  const options = {
    url: process.env.CTM_PERF_SMOKE_URL || '',
    idleMs: DEFAULT_IDLE_MS,
    stormMs: DEFAULT_STORM_MS,
    concurrency: DEFAULT_CONCURRENCY,
    syntheticBlockMs: parseNonNegativeInteger(process.env.CTM_PERF_SMOKE_SYNTHETIC_BLOCK_MS || 0, 'CTM_PERF_SMOKE_SYNTHETIC_BLOCK_MS'),
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--help' || flag === '-h') return { help: true };
    const value = argv[index + 1];
    if (flag === '--url') options.url = value || '';
    else if (flag === '--idle-ms') options.idleMs = parseNonNegativeInteger(value, flag);
    else if (flag === '--storm-ms') options.stormMs = parseNonNegativeInteger(value, flag);
    else if (flag === '--concurrency') options.concurrency = parseNonNegativeInteger(value, flag);
    else if (flag === '--synthetic-block-ms') options.syntheticBlockMs = parseNonNegativeInteger(value, flag);
    else throw new Error(`unknown argument: ${flag}`);
    index += 1;
  }
  if (!options.url) throw new Error(`--url is required. ${usage()}`);
  if (options.concurrency < 1) throw new Error('--concurrency must be at least 1');
  return options;
}

function validateDevUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error(`invalid --url: ${value}`); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('perf smoke requires an http(s) dev URL');
  if (!['127.0.0.1', 'localhost', '::1'].includes(url.hostname)) throw new Error('perf smoke only targets a loopback dev URL');
  if (PRIMARY_PORTS.has(url.port)) throw new Error(`perf smoke refuses primary port ${url.port}`);
  return url;
}

function endpoint(url, pathname) {
  return new URL(pathname, url).toString();
}

async function readJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
  return response.json();
}

async function postJson(url, body) {
  const response = await fetch(url, {
    method: 'POST',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
  return response.json();
}

function createCodexBurstFrame(targetBytes = CODEX_BURST_FRAME_BYTES) {
  const prefix = '\x1b[?2026h\x1b[2J\x1b[H';
  const suffix = '\r\n🙂 Working (9s - esc to interrupt)\x1b[?2026l';
  const minimum = Buffer.byteLength(prefix + suffix, 'utf8');
  const bodyBytes = Math.max(0, Math.floor(Number(targetBytes) || 0) - minimum);
  return `${prefix}${'x'.repeat(bodyBytes)}${suffix}`;
}

function createCodexBurstFrames(targetBytes = CODEX_BURST_BYTES) {
  const frames = [];
  let remaining = Math.max(1, Math.floor(Number(targetBytes) || 0));
  while (remaining > 0) {
    const frame = createCodexBurstFrame(Math.min(CODEX_BURST_FRAME_BYTES, remaining));
    frames.push(frame);
    remaining -= Buffer.byteLength(frame, 'utf8');
  }
  return frames;
}

function createCodexBurst(targetBytes = CODEX_BURST_BYTES) {
  return createCodexBurstFrames(targetBytes).join('');
}

function createCodexBurstChunks(targetBytes = CODEX_BURST_FRAME_BYTES) {
  const frame = createCodexBurst(targetBytes);
  const eraseMarker = frame.indexOf('\x1b[2J');
  const emoji = frame.indexOf('🙂');
  if (eraseMarker < 0 || emoji < 0) return [frame];
  return [
    frame.slice(0, eraseMarker + 1),
    frame.slice(eraseMarker + 1, emoji + 2),
    frame.slice(emoji + 2),
  ].filter(Boolean);
}

async function runCodexBurstStorm(url) {
  const burstUrl = endpoint(url, '/api/diagnostics/test/codex-burst');
  const results = await Promise.all(
    createCodexBurstFrames().map(burst => postJson(burstUrl, {
      chunks: createCodexBurstChunks(Buffer.byteLength(burst, 'utf8')),
    })),
  );
  if (results.some(result => !result?.ok)) {
    throw new Error('synthetic Codex burst was not accepted');
  }
  if (results.some(result => (
    result.productionPath !== true
    || result.pipeline?.flushOutput !== true
    || result.pipeline?.classifierFan !== true
    || result.pipeline?.holds !== true
    || result.pipeline?.outputBudget !== true
  ))) {
    throw new Error('Codex storm did not traverse the production flush pipeline');
  }
  const maxClassifyMs = Math.max(0, ...results.map(result => Number(result.maxClassifyMs) || 0));
  if (maxClassifyMs > CODEX_CLASSIFY_SEGMENT_BUDGET_MS) {
    throw new Error(
      `Codex classify segment ${maxClassifyMs}ms exceeds ${CODEX_CLASSIFY_SEGMENT_BUDGET_MS}ms`,
    );
  }
  return { frames: results.length, maxClassifyMs };
}

async function warmCodexBurstHarness(url) {
  const burstUrl = endpoint(url, '/api/diagnostics/test/codex-burst');
  const deadline = Date.now() + 30_000;
  let result;
  while (!result) {
    try {
      result = await postJson(burstUrl, { chunks: createCodexBurstChunks() });
    } catch (error) {
      if (!/returned HTTP 503$/.test(error.message) || Date.now() >= deadline) throw error;
      await sleep(250);
    }
  }
  if (
    !result?.ok
    || result.productionPath !== true
    || result.pipeline?.flushOutput !== true
    || result.pipeline?.classifierFan !== true
    || result.pipeline?.holds !== true
    || result.pipeline?.outputBudget !== true
  ) {
    throw new Error('Codex storm did not traverse the production flush pipeline');
  }
}

function metric(payload, paths) {
  for (const path of paths) {
    let value = payload;
    for (const key of path) value = value?.[key];
    const number = Number(value);
    if (Number.isFinite(number)) return number;
  }
  return 0;
}

function maxMetric(payload, paths) {
  return Math.max(0, ...paths.map(path => metric(payload, [path])));
}

async function sleep(ms) {
  if (ms) await new Promise(resolve => setTimeout(resolve, ms));
}

async function runPollStorm(url, durationMs, concurrency) {
  const deadline = Date.now() + durationMs;
  const pollUrl = endpoint(url, '/api/diagnostics/event-loop');
  await Promise.all(Array.from({ length: concurrency }, async () => {
    do {
      await readJson(pollUrl);
    } while (Date.now() < deadline);
  }));
}

function assertBudgets(eventLoop, dbBudget, perfSummary) {
  const p99BlockMs = maxMetric(eventLoop, [
    ['delay', 'p99Ms'],
    ['p99BlockMs'],
  ]);
  // Keep a separate maximum guard. Folding this into p99 hides whether a run
  // failed the percentile SLO or only observed one bounded outlier.
  const maxBlockMs = maxMetric(eventLoop, [
    ['delay', 'maxMs'],
    ['maxBlockMs'],
    ['p99BlockMs'],
  ]);
  const dbBudgetOver100ms = maxMetric(dbBudget, [['budgetWarnings'], ['slowCalls'], ['dbBudgetOver100ms']]);
  const mainWriteEscapes = maxMetric(perfSummary, [['mainWriteEscapes', 'count'], ['mainWriteEscapeCount']]);
  const failures = [];
  if (p99BlockMs > P99_BLOCK_BUDGET_MS) failures.push(`p99 block ${p99BlockMs}ms exceeds ${P99_BLOCK_BUDGET_MS}ms`);
  if (maxBlockMs > MAX_BLOCK_BUDGET_MS) failures.push(`max block ${maxBlockMs}ms exceeds ${MAX_BLOCK_BUDGET_MS}ms`);
  if (dbBudgetOver100ms !== 0) failures.push(`${dbBudgetOver100ms} db-budget operations exceeded 100ms`);
  if (mainWriteEscapes !== 0) failures.push(`${mainWriteEscapes} main-write escapes observed`);
  return { p99BlockMs, maxBlockMs, dbBudgetOver100ms, mainWriteEscapes, failures };
}

async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(usage());
    return;
  }
  const url = validateDevUrl(options.url);
  console.log(`[perf-smoke] target ${url.origin}; idle ${options.idleMs}ms; poll storm ${options.stormMs}ms x${options.concurrency}`);
  await warmCodexBurstHarness(url);
  await sleep(Math.min(10_000, options.idleMs));
  await readJson(endpoint(url, '/api/diagnostics/event-loop?reset=1'));
  await readJson(endpoint(url, '/api/diagnostics/main-db-budget?reset=1'));
  await sleep(options.idleMs);
  await Promise.all([
    runPollStorm(url, options.stormMs, options.concurrency),
    runCodexBurstStorm(url),
  ]);
  if (options.syntheticBlockMs > 0) {
    const blockUrl = endpoint(url, `/api/diagnostics/test/block-main?ms=${options.syntheticBlockMs}`);
    const injected = await postJson(blockUrl);
    if (!injected?.ok) throw new Error('synthetic main-loop block was not accepted');
    // Let the lag detector's next tick account for the synchronous request.
    await sleep(250);
  }
  const [eventLoop, dbBudget, perfSummary] = await Promise.all([
    readJson(endpoint(url, '/api/diagnostics/event-loop')),
    readJson(endpoint(url, '/api/diagnostics/main-db-budget')),
    readJson(endpoint(url, '/api/diagnostics/perf-summary')),
  ]);
  const result = assertBudgets(eventLoop, dbBudget, perfSummary);
  if (result.failures.length) throw new Error(result.failures.join('; '));
  console.log(`[perf-smoke] ok (p99=${result.p99BlockMs}ms, max=${result.maxBlockMs}ms, db-budget=${result.dbBudgetOver100ms}, main-write-escapes=${result.mainWriteEscapes})`);
}

if (require.main === module) {
  main().catch(error => {
    console.error(`[perf-smoke] failed: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  assertBudgets,
  createCodexBurst,
  createCodexBurstChunks,
  createCodexBurstFrames,
  parseArgs,
  runCodexBurstStorm,
  validateDevUrl,
  warmCodexBurstHarness,
};
