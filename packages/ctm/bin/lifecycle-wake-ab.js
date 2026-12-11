#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const { analyzeMcpWakeExperiment } = require('../lib/lifecycle-r2-analysis');

function parseArgs(argv) {
  const parsed = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (!value.startsWith('--')) parsed._.push(value);
    else if (value === '--allow-short' || value === '--safe-tool-contract') parsed[value.slice(2)] = true;
    else parsed[value.slice(2)] = argv[++index];
  }
  return parsed;
}

function usage() {
  return [
    'Usage:',
    '  lifecycle-wake-ab.js collect --base-url URL --session ID --provider claude|codex --arm normal|mcp-free --out FILE [--cycles 20] [--token TOKEN]',
    '  lifecycle-wake-ab.js analyze FILE [FILE...] [--safe-tool-contract]',
  ].join('\n');
}

async function jsonRequest(baseUrl, pathname, options = {}) {
  const url = new URL(pathname, baseUrl);
  const headers = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.body) headers['Content-Type'] = 'application/json';
  const response = await fetch(url, {
    method: options.method || 'GET',
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.ok === false) {
    throw new Error(`${options.method || 'GET'} ${url.pathname}: ${payload.error || payload.code || response.status}`);
  }
  return payload;
}

async function poll(fn, predicate, { timeoutMs = 180_000, intervalMs = 250 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let value;
  while (Date.now() < deadline) {
    value = await fn();
    if (predicate(value)) return value;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for wake experiment state: ${JSON.stringify(value)}`);
}

function phaseElapsed(phases, name) {
  const admitted = typeof phases?.admitted === 'number' ? phases.admitted : NaN;
  const value = typeof phases?.[name] === 'number' ? phases[name] : NaN;
  return Number.isFinite(admitted) && Number.isFinite(value) && value >= admitted ? value - admitted : null;
}

async function collect(options) {
  const baseUrl = options['base-url'];
  const sessionId = options.session;
  const provider = options.provider;
  const arm = options.arm;
  const outputPath = options.out;
  const cycles = Math.max(1, Number(options.cycles || 20));
  if (!baseUrl || !sessionId || !['claude', 'codex'].includes(provider) || !['normal', 'mcp-free'].includes(arm) || !outputPath) {
    throw new Error(usage());
  }
  if (cycles < 20 && !options['allow-short']) {
    throw new Error('Collection requires at least 20 cycles; --allow-short is for automated harness tests only.');
  }
  const diagnostics = await jsonRequest(baseUrl, '/api/diagnostics/lifecycle', { token: options.token });
  if (diagnostics.wakeExperimentArm !== arm) {
    throw new Error(`Dev instance arm mismatch: expected ${arm}, diagnostics reports ${diagnostics.wakeExperimentArm || 'none'}`);
  }
  const rows = [];
  for (let cycle = 0; cycle < cycles; cycle += 1) {
    await jsonRequest(baseUrl, `/api/sessions/${encodeURIComponent(sessionId)}/park`, {
      method: 'POST', token: options.token, body: { reason: 'wake-experiment' },
    });
    await poll(
      () => jsonRequest(baseUrl, '/api/diagnostics/lifecycle', { token: options.token }),
      value => value.sessions?.some(session => session.id === sessionId && session.state === 'parked'),
    );
    const wakeStartedAt = Date.now();
    await jsonRequest(baseUrl, `/api/sessions/${encodeURIComponent(sessionId)}/wake`, {
      method: 'POST', token: options.token, body: { source: 'api', clientKind: 'api' },
    });
    const completed = await poll(
      () => jsonRequest(baseUrl, '/api/diagnostics/lifecycle', { token: options.token }),
      value => value.events?.some(event => event.type === 'wake-outcome' && event.id === sessionId && event.at >= wakeStartedAt),
    );
    const event = [...completed.events].reverse()
      .find(item => item.type === 'wake-outcome' && item.id === sessionId && item.at >= wakeStartedAt);
    rows.push({
      cycle: cycle + 1,
      provider,
      arm,
      outcome: event.outcome,
      phases: event.phases || {},
      firstOutputMs: phaseElapsed(event.phases, 'firstOutput'),
      promptReadyMs: phaseElapsed(event.phases, 'promptReady'),
    });
    fs.writeFileSync(outputPath, `${JSON.stringify({ generatedAt: new Date().toISOString(), baseUrl, sessionId, provider, arm, rows }, null, 2)}\n`);
  }
  return { generatedAt: new Date().toISOString(), baseUrl, sessionId, provider, arm, rows };
}

async function main() {
  const command = process.argv[2];
  const options = parseArgs(process.argv.slice(3));
  if (command === 'collect') {
    const output = await collect(options);
    process.stdout.write(`${JSON.stringify({ ok: true, samples: output.rows.length, out: options.out }, null, 2)}\n`);
    return;
  }
  if (command === 'analyze') {
    if (!options._.length) throw new Error(usage());
    const inputs = options._.map(file => JSON.parse(fs.readFileSync(file, 'utf8')));
    const report = analyzeMcpWakeExperiment({
      rows: inputs.flatMap(input => input.rows || []),
      safePerSessionToolContract: options['safe-tool-contract'] === true,
    });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (Object.values(report.providers).some(provider => !provider.enoughSamples)) process.exitCode = 3;
    return;
  }
  throw new Error(usage());
}

if (require.main === module) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 2;
  });
}

module.exports = { collect, jsonRequest, parseArgs, phaseElapsed, poll };
