#!/usr/bin/env node
'use strict';

// Generates/checks
// lint/main-sync-io-baseline.json, the ratchet baseline for tests/main-sync-io-budget.test.js.
// Reuses tests/helpers/main-sync-io-units.js — no duplicated fixture/measurement logic.
//
// Usage:
//   node bin/main-sync-io-baseline.js --write   builds the corpus, measures, writes the baseline
//   node bin/main-sync-io-baseline.js [--check] builds the corpus, measures, exits 1 on any
//                                                increase/new key over the committed baseline

const fs = require('node:fs');
const path = require('node:path');

const BASELINE_PATH = path.join(__dirname, '..', 'lint', 'main-sync-io-baseline.json');

function sortedDeep(measured) {
  const out = {};
  for (const unit of Object.keys(measured).sort()) {
    const fns = measured[unit] || {};
    const outFns = {};
    for (const fn of Object.keys(fns).sort()) outFns[fn] = fns[fn];
    out[unit] = outFns;
  }
  return out;
}

function formatTable(measured, baseline) {
  const units = Object.keys(measured).sort();
  const lines = ['unit\tfn\tbaseline\tmeasured'];
  for (const unit of units) {
    const fns = Object.keys(measured[unit] || {}).sort();
    for (const fn of fns) {
      const b = (baseline[unit] && baseline[unit][fn]) || 0;
      lines.push(`${unit}\t${fn}\t${b}\t${measured[unit][fn]}`);
    }
  }
  return lines.join('\n');
}

async function main() {
  const args = process.argv.slice(2);
  const write = args.includes('--write');

  const census = require('../lib/sync-io-census');
  const perfTracker = require('../lib/perf-tracker');
  const { makeTmpCorpusRoot, buildFixtureCorpus, withCorpusEnv, measureUnits, compareToBaseline } = require('../tests/helpers/main-sync-io-units');

  // Explicit arming (lib/sync-io-census.js `_shouldArm({ census: true })` → 'explicit') —
  // this tool sets NO env vars at all. withCorpusEnv() (below) already sets HOME /
  // MEMDA_SESSIONS_DIR / the desktop-scan disable for the fixture corpus; DEV_CTM_PORT and
  // CTM_FS_CENSUS are not needed on this path.
  census.arm({ census: true });
  if (!census.isEnabled()) {
    console.error('[main-sync-io-baseline] census failed to arm via arm({ census: true })');
    process.exit(1);
  }

  // Reuse the shared helper's own tmp-root builder (its prefix is deliberately
  // hyphen-free -- see its own comment on why decode-project-entry.js's backtracking
  // search cares about that) instead of a second, differently-prefixed mkdtemp here.
  const tmpDir = makeTmpCorpusRoot();
  try {
    const corpus = buildFixtureCorpus(tmpDir);
    const { measured } = await withCorpusEnv(corpus, () => measureUnits({ census, perfTracker }));

    let baseline = {};
    try { baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8')); } catch { baseline = {}; }

    console.log(formatTable(measured, baseline));

    if (write) {
      const sorted = sortedDeep(measured);
      fs.mkdirSync(path.dirname(BASELINE_PATH), { recursive: true });
      fs.writeFileSync(BASELINE_PATH, JSON.stringify(sorted, null, 2) + '\n');
      console.log(`[main-sync-io-baseline] wrote ${BASELINE_PATH}`);
      return;
    }

    const result = compareToBaseline(measured, baseline);
    if (!result.ok) {
      console.error('[main-sync-io-baseline] increase(s) over baseline:', JSON.stringify(result.increases, null, 2));
      if (result.newKeys.length) console.error('[main-sync-io-baseline] new keys:', result.newKeys.join(', '));
      process.exitCode = 1;
      return;
    }
    console.log('[main-sync-io-baseline] OK — no increase over lint/main-sync-io-baseline.json');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
