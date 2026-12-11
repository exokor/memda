#!/usr/bin/env node
'use strict';

// Feature-registry ratchets. Companion to tools/flag-lint.js (the raw-env-read
// ratchet) — this script adds two ratchets:
//
//   1. Coverage: every raw process.env.CTM_*/MEMDA_* read found by a LIVE
//      scan (tools/flag-lint.js's own scanProject over its own roots/exclude
//      config — NOT the flag-read-baseline.json file, which can go stale:
//      it only ever shrinks by explicit --update-baseline and is allowed to
//      contain names for code that has since moved to a comment or been
//      deleted) must correspond to a registered feature-manifest entry. A
//      live raw read with NO manifest entry is an error — the manifest is
//      the ledger of record and must not silently fall behind real source.
//   2. Flag-count ratchet ("the flag-count cap"): the count of non-'removed'
//      manifest entries per project may only shrink. --update-baseline
//      shrinks; growing it requires manually editing the baseline (mirrors
//      tools/flag-lint.js's --update-baseline-only-shrinks contract).
//   3. Expired-experimental gate: any stage:'experimental'
//      entry whose `expires` date has passed fails the lint outright,
//      regardless of baselines — there is no ratchet for this, it's a hard
//      stop until the entry is triaged to stable/ops/removed.
//
// --init-baseline / --update-baseline / --report mirror tools/flag-lint.js's
// CLI shape and baseline-mutation-is-shrink-only contract.

const fs = require('node:fs');
const path = require('node:path');
const flagLint = require('./flag-lint');

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function loadConfig(args) {
  const requested = option(args, '--config');
  if (!requested) throw new Error('usage: flag-registry-lint.js --config <path> [--update-baseline|--init-baseline|--report]');
  const configPath = path.resolve(requested);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const configDir = path.dirname(configPath);
  const projectRoot = path.resolve(configDir, config.projectRoot || '..');
  const countBaselinePath = path.resolve(configDir, config.countBaselinePath || 'feature-count-baseline.json');
  const healthBaselinePath = path.resolve(configDir, config.healthBaselinePath || 'feature-health-baseline.json');
  const featureRegistryRequire = path.resolve(configDir, config.featureRegistryRequire);
  const flagLintConfigPath = path.resolve(configDir, config.flagLintConfig || 'flag-read.config.json');
  return {
    config, configDir, projectRoot, countBaselinePath, healthBaselinePath, featureRegistryRequire, flagLintConfigPath,
  };
}

function readJson(file) {
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function loadRegistry(featureRegistryRequire) {
  delete require.cache[require.resolve(featureRegistryRequire)];
  // eslint-disable-next-line global-require, import/no-dynamic-require
  return require(featureRegistryRequire);
}

function liveScanResults(flagLintConfigPath) {
  const { config, projectRoot } = flagLint.loadConfig(['--config', flagLintConfigPath]);
  return flagLint.scanProject({ config, projectRoot });
}

function coverageFailures(scanResults, registeredEnvNames) {
  const failures = [];
  for (const [file, names] of Object.entries(scanResults || {})) {
    for (const name of names) {
      if (!registeredEnvNames.has(name)) {
        failures.push(`${file}: process.env.${name} is read in source but has NO feature-manifest entry (run tools/generate-feature-manifest.js --write)`);
      }
    }
  }
  return failures;
}

function main() {
  const args = process.argv.slice(2);
  const modes = ['--update-baseline', '--init-baseline', '--report'].filter((m) => args.includes(m));
  if (modes.length > 1) throw new Error(`only one mode may be used at a time: ${modes.join(', ')}`);

  const ctx = loadConfig(args);
  const registry = loadRegistry(ctx.featureRegistryRequire);
  const listed = registry.listFeatures();
  const nonRemoved = listed.filter((f) => f.stage !== 'removed');
  const registeredEnvNames = new Set(listed.map((f) => f.env));

  const healthPercent = registry.healthPercent();
  const stale = registry.potentiallyStaleEntries();

  if (args.includes('--report')) {
    process.stdout.write('[flag-registry-lint] inventory\n');
    const hist = {};
    for (const f of listed) hist[f.stage] = (hist[f.stage] || 0) + 1;
    process.stdout.write(`  total entries: ${listed.length}; non-removed: ${nonRemoved.length}\n`);
    process.stdout.write(`  stage histogram: ${JSON.stringify(hist)}\n`);
    process.stdout.write(`  health%: ${healthPercent.toFixed(2)} (${stale.length} potentially-stale of ${listed.length})\n`);
    return;
  }

  if (args.includes('--init-baseline')) {
    if (fs.existsSync(ctx.countBaselinePath)) {
      throw new Error(`--init-baseline refuses to overwrite an existing baseline: ${path.relative(ctx.projectRoot, ctx.countBaselinePath)} (use --update-baseline to shrink it instead)`);
    }
    writeJson(ctx.countBaselinePath, { version: 1, nonRemovedCount: nonRemoved.length });
    process.stdout.write(`[flag-registry-lint] wrote initial count baseline (${nonRemoved.length}) at ${path.relative(ctx.projectRoot, ctx.countBaselinePath)}\n`);
    if (fs.existsSync(ctx.healthBaselinePath)) {
      throw new Error(`--init-baseline refuses to overwrite an existing health baseline: ${path.relative(ctx.projectRoot, ctx.healthBaselinePath)} (use --update-baseline to raise it instead)`);
    }
    writeJson(ctx.healthBaselinePath, { version: 1, healthPercent });
    process.stdout.write(`[flag-registry-lint] wrote initial health baseline (${healthPercent.toFixed(2)}%) at ${path.relative(ctx.projectRoot, ctx.healthBaselinePath)}\n`);
    return;
  }

  if (args.includes('--update-baseline')) {
    const existing = readJson(ctx.countBaselinePath) || { version: 1, nonRemovedCount: nonRemoved.length };
    if (nonRemoved.length > existing.nonRemovedCount) {
      throw new Error(`count baseline update aborted; would GROW from ${existing.nonRemovedCount} to ${nonRemoved.length} non-removed entries (baseline unchanged) — flag-count ratchet only shrinks`);
    }
    writeJson(ctx.countBaselinePath, { version: 1, nonRemovedCount: nonRemoved.length });
    process.stdout.write(`[flag-registry-lint] updated count baseline to ${nonRemoved.length}\n`);

    const existingHealth = readJson(ctx.healthBaselinePath) || { version: 1, healthPercent };
    if (healthPercent < existingHealth.healthPercent) {
      throw new Error(`health baseline update aborted; would DROP from ${existingHealth.healthPercent.toFixed(2)}% to ${healthPercent.toFixed(2)}% (baseline unchanged) — health% only rises`);
    }
    writeJson(ctx.healthBaselinePath, { version: 1, healthPercent });
    process.stdout.write(`[flag-registry-lint] updated health baseline to ${healthPercent.toFixed(2)}%\n`);
    return;
  }

  const failures = [];

  const coverage = coverageFailures(liveScanResults(ctx.flagLintConfigPath), registeredEnvNames);
  failures.push(...coverage);

  const countBaseline = readJson(ctx.countBaselinePath);
  if (!countBaseline) {
    failures.push(`no feature-count baseline at ${path.relative(ctx.projectRoot, ctx.countBaselinePath)}; run --init-baseline once to bootstrap`);
  } else if (nonRemoved.length > countBaseline.nonRemovedCount) {
    failures.push(`flag-count ratchet: non-removed entries grew from ${countBaseline.nonRemovedCount} to ${nonRemoved.length} (registry may only shrink unless a commit adding one also removes one)`);
  }

  // The flag-count ratchet becomes "health-% only rises" — a lapsed `expires`
  // on any non-removed entry (any stage, not just experimental) drags
  // health% down and fails the gate the moment it drops below baseline.
  const healthBaseline = readJson(ctx.healthBaselinePath);
  if (!healthBaseline) {
    failures.push(`no feature-health baseline at ${path.relative(ctx.projectRoot, ctx.healthBaselinePath)}; run --init-baseline once to bootstrap`);
  } else if (healthPercent < healthBaseline.healthPercent) {
    failures.push(`health% ratchet: dropped from ${healthBaseline.healthPercent.toFixed(2)}% to ${healthPercent.toFixed(2)}% (health% only rises); potentially-stale: ${stale.join(', ') || '(none named — check tunables)'}`);
  }

  const expired = registry.expiredExperimentalEntries();
  if (expired.length) {
    failures.push(`expired experimental entries (past their 'expires' date, must be triaged to stable/ops/removed): ${expired.join(', ')}`);
  }

  if (failures.length) {
    process.stderr.write(`[flag-registry-lint] failed\n  - ${failures.join('\n  - ')}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`[flag-registry-lint] ok (${nonRemoved.length} non-removed entries, ${listed.length} total, health% ${healthPercent.toFixed(2)}, 0 expired experimental, coverage clean)\n`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[flag-registry-lint] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = { coverageFailures, liveScanResults };
