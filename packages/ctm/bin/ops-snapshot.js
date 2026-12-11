#!/usr/bin/env node
'use strict';

// Prints the ATTRIBUTABLE state of a dev CTM
// instance -- the pressure verdict (with winningTerm+inputs), a lifecycle summary, and an
// activation-diagnostics summary -- as one JSON object. Used by meta-tests and by experiments
// that compare two instances' attributed state side by side.
//
// SAFETY (non-negotiable): this is a dev-instance-only tool. It refuses ports 3456
// and 3457 (the primary) outright -- not even a read-only GET reaches them from this script.
//
// Usage: node bin/ops-snapshot.js --port <devPort> [--host 127.0.0.1] [--timeout-ms 5000]

const http = require('node:http');

const FORBIDDEN_PORTS = new Set(['3456', '3457']);

function parseArgs(argv) {
  const args = { port: '', host: '127.0.0.1', timeoutMs: 5000 };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--port') args.port = String(argv[++i] || '');
    else if (argv[i] === '--host') args.host = String(argv[++i] || '127.0.0.1');
    else if (argv[i] === '--timeout-ms') args.timeoutMs = Math.max(500, Number(argv[++i]) || 5000);
  }
  return args;
}

function getJson(host, port, path, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, path, method: 'GET', timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error(`${path} -> HTTP ${res.statusCode}`));
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (error) {
          reject(new Error(`${path} -> invalid JSON: ${error.message}`));
        }
      });
    });
    req.on('timeout', () => { req.destroy(new Error(`${path} -> timed out after ${timeoutMs}ms`)); });
    req.on('error', reject);
    req.end();
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.port) {
    console.error('ops-snapshot: --port <devPort> is required (the primary is never a valid target -- see below).');
    process.exit(2);
  }
  if (FORBIDDEN_PORTS.has(args.port)) {
    // 11.4 (non-negotiable): "no contact with 3456/3457 at all, not even a read-only GET,
    // from any agent". This check exists so a copy-pasted --port 3456 fails LOUDLY here
    // rather than silently querying the user's live primary.
    console.error(`ops-snapshot: refusing to contact port ${args.port} -- that is the PRIMARY instance. Use a dev instance from tools/dev.sh --fresh.`);
    process.exit(1);
  }

  const errors = [];
  let perfSummary = null;
  let lifecycle = null;
  let sessionDiagnostics = null;
  let restarts = null;

  try {
    perfSummary = await getJson(args.host, args.port, '/api/diagnostics/perf-summary', args.timeoutMs);
  } catch (error) {
    errors.push(`perf-summary: ${error.message}`);
  }
  try {
    lifecycle = await getJson(args.host, args.port, '/api/diagnostics/lifecycle', args.timeoutMs);
  } catch (error) {
    errors.push(`lifecycle: ${error.message}`);
  }
  try {
    sessionDiagnostics = await getJson(args.host, args.port, '/api/diagnostics/session-diagnostics?event=terminal-activation&limit=50', args.timeoutMs);
  } catch (error) {
    errors.push(`session-diagnostics: ${error.message}`);
  }
  try {
    // Attributable restarts row -- who/why restarted this instance,
    // and whether the previous exit was clean, at a glance in the snapshot.
    restarts = await getJson(args.host, args.port, '/api/diagnostics/restarts?limit=10', args.timeoutMs);
  } catch (error) {
    errors.push(`restarts: ${error.message}`);
  }

  const pressure = perfSummary?.pressure || lifecycle?.pressure || null;
  const snapshot = {
    generatedAt: Date.now(),
    port: Number(args.port),
    // The ONE pressure authority -- winningTerm and its full inputs, so a
    // reader never has to guess which raw signal caused shedding/pauseBatch.
    pressure: pressure ? {
      hostPressure: pressure.hostPressure,
      shedding: pressure.shedding,
      pauseBatch: pressure.pauseBatch,
      winningTerm: pressure.winningTerm,
      inputs: pressure.inputs,
      rule: pressure.rule,
      hysteresisUntil: pressure.hysteresisUntil,
    } : null,
    lifecycle: lifecycle ? {
      counts: lifecycle.counts || null,
      warnEpisode: lifecycle.warnEpisode || null,
      activationGate: lifecycle.activationGate || null,
      budgetInputKind: lifecycle.budgetInputKind ?? null,
    } : null,
    activationDiagnostics: sessionDiagnostics ? {
      rows: Array.isArray(sessionDiagnostics.rows) ? sessionDiagnostics.rows.length : 0,
      truncated: !!sessionDiagnostics.truncated,
      recent: Array.isArray(sessionDiagnostics.rows) ? sessionDiagnostics.rows.slice(0, 10) : [],
    } : null,
    // Attributable restarts: last N ledger entries -- {at, method,
    // requester, reason, force, guardVerdict, build} -- so who/why restarted
    // this instance is visible in the same snapshot as pressure/lifecycle.
    restarts: restarts ? {
      count: Number(restarts.count) || 0,
      entries: Array.isArray(restarts.entries) ? restarts.entries : [],
    } : null,
    errors,
  };

  process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
  process.exit(errors.length > 0 && !pressure && !lifecycle ? 1 : 0);
}

main().catch((error) => {
  console.error(`ops-snapshot: fatal: ${error.message}`);
  process.exit(1);
});
