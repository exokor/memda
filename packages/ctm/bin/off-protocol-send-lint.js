#!/usr/bin/env node
'use strict';

// Off-protocol send ratchet.
//
// Counts raw `ws.send(`/`socket.send(`/`client.send(` call sites in
// server.js + lib/**/*.js that are NOT the single admitted-send primitive
// itself (lib/ws-send-admission.js's own `ws.send(encoded, ...)` call is the
// one legitimate implementation of the choke point everything else routes
// through). Most JSON.stringify send sites flow THROUGH
// _wsSend/_sendWsJsonBounded/ctx.send — those are fine and not what this
// ratchet targets. This lint targets a *direct* `.send(` bypass that skips
// the choke point (and therefore skips env stamping) entirely.
//
// Ratchet, not a hard-fail: same "baseline frozen, direction down" contract
// as bin/session-access-lint.js / ../../../tools/file-size-lint.js.
// --update-baseline rewrites the baseline DOWNWARD only (or bootstraps a
// missing entry at its current count).
//
// Usage:
//   node bin/off-protocol-send-lint.js
//   node bin/off-protocol-send-lint.js --update-baseline

const fs = require('node:fs');
const path = require('node:path');
const { maskNonCode } = require('../../../tools/lib/lint-mask');
const { applyRelocation, countTable, fromCountTable } = require('../lib/baseline-relocation');

const ROOT = path.join(__dirname, '..');
const BASELINE_PATH = path.join(ROOT, 'lint', 'off-protocol-send-baseline.json');

// The ONE legitimate implementation of the primitive -- excluded from the count.
const EXEMPT_FILES = new Set(['lib/ws-send-admission.js']);

const SEND_RE = /\b(?:ws|socket|client)\.send\(/g;

function walk(dir, exts, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      walk(full, exts, out);
    } else if (exts.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

function relFromRoot(p) {
  return path.relative(ROOT, p).replace(/\\/g, '/');
}

function countFile(file) {
  const text = fs.readFileSync(file, 'utf8');
  const masked = maskNonCode(text);
  const matches = masked.match(SEND_RE);
  return matches ? matches.length : 0;
}

function collectCounts() {
  const files = [
    path.join(ROOT, 'server.js'),
    ...walk(path.join(ROOT, 'lib'), new Set(['.js'])),
  ];
  const counts = {};
  for (const file of files) {
    const rel = relFromRoot(file);
    if (EXEMPT_FILES.has(rel)) continue;
    const n = countFile(file);
    if (n > 0) counts[rel] = n;
  }
  return counts;
}

function loadBaseline(file = BASELINE_PATH) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
}

function main() {
  const args = process.argv.slice(2);
  const counts = collectCounts();
  // The shared `--relocate-baseline <source=destination,...>` cohort arithmetic.
  // The baseline here is a flat `{ rel: n }` table, i.e. already the shared normal form.
  const relocationIndex = args.indexOf('--relocate-baseline');
  if (relocationIndex !== -1) {
    const result = relocateBaseline(BASELINE_PATH, counts, args[relocationIndex + 1]);
    if (!result.ok) {
      console.error(`[off-protocol-send-lint] FAIL — ${result.failures.join('\n  ')}`);
      process.exitCode = 1;
      return;
    }
    console.log(`[off-protocol-send-lint] relocated ${result.relocation.source} into ${result.relocation.destinations.join(', ')}`);
    return;
  }
  if (args.includes('--update-baseline')) {
    const prior = loadBaseline();
    const next = {};
    for (const [file, n] of Object.entries(counts)) {
      next[file] = Math.min(n, prior[file] ?? n);
    }
    fs.writeFileSync(BASELINE_PATH, `${JSON.stringify(next, Object.keys(next).sort(), 2)}\n`);
    console.log(`[off-protocol-send-lint] baseline updated: ${Object.keys(next).length} file(s)`);
    return;
  }
  const baseline = loadBaseline();
  const regressions = [];
  for (const [file, n] of Object.entries(counts)) {
    const allowed = baseline[file] ?? 0;
    if (n > allowed) regressions.push({ file, n, allowed });
  }
  if (regressions.length) {
    console.error('[off-protocol-send-lint] FAIL — off-protocol .send( count increased:');
    for (const r of regressions) console.error(`  ${r.file}: ${r.n} > baseline ${r.allowed}`);
    console.error('Route new sends through _wsSend (server.js) so env stamping applies, or update the baseline (with justification) via --update-baseline.');
    process.exit(1);
  }
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  console.log(`[off-protocol-send-lint] OK — ${total} off-protocol .send( site(s), within baseline`);
}

// The shared `--relocate-baseline <source=destination,...>` cohort arithmetic.
// The baseline is a flat `{ rel: n }` table -- already the shared normal form. Exported so a
// meta-test can drive it against a fixture tree without mutating the real ledger.
function relocateBaseline(baselinePath, counts, specification) {
  const result = applyRelocation(loadBaseline(baselinePath), specification, {
    files: (document) => countTable(document),
    setFiles: (_document, table) => fromCountTable(table),
    scanTable: countTable(counts),
  });
  if (result.failures.length) return { ok: false, failures: result.failures };
  fs.writeFileSync(baselinePath, `${JSON.stringify(result.baseline, Object.keys(result.baseline).sort(), 2)}\n`);
  return { ok: true, relocation: result.relocation, baseline: result.baseline };
}

if (require.main === module) main();

module.exports = { collectCounts, countFile, loadBaseline, main, relocateBaseline };
