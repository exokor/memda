#!/usr/bin/env node
'use strict';

// Ratchet lint: raw rssMB/liveRssMB/
// processTreeRssBytes reads inside the memory-DECISION modules -- the places that pick a
// park victim, size a park cap, or gate a budget. Those decisions route through
// sessionMemoryMB()/MemoryBudgetController.observe() (footprint-first, rss fallback);
// this lint stops a NEW raw rssMB read from creeping back into a decision site outside
// that seam. Same config/baseline/ratchet shape as bin/session-access-lint.js and
// ../../../tools/flag-lint.js: a baseline ceiling per (file, region), never allowed to grow.
//
// Scope is deliberately narrow -- only the modules/regions this lint calls
// "decision" sites (lib/session-lifecycle.js, lib/restore-auto-resume-policy.js, and the
// _runLifecycleSweep/_enforceLifecycleCap regions of server.js). Display-only reads
// elsewhere (diagnostics routes, journal records, the UI) are not inventoried here --
// they were never part of the seam.
//
// --update-baseline rewrites the baseline DOWNWARD only (never raises an existing
// ceiling, never adds a brand-new region above maxNewRegionOccurrences) -- same
// no-override-flag ratchet contract as the sibling lints.

const fs = require('node:fs');
const path = require('node:path');
const { maskNonCode } = require('../../../tools/lib/lint-mask');
// A target that still names `server.js` (the split entry loader) must resolve to the
// whole split source, so extractFunctionBody() still finds the _runLifecycleSweep/_enforceLifecycleCap
// regions the split moved into server/parts/*. A target naming a part file reads that file's own
// text, unchanged.
const { readSplitSource } = require('../lib/split-logical-source');

const PATTERN = /\brssMB\b|\bliveRssMB\b|\bprocessTreeRssBytes\b/g;
const DEFAULT_MAX_NEW_REGION_OCCURRENCES = 0;

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function loadConfig(args) {
  const requested = option(args, '--config');
  if (!requested) throw new Error('usage: memory-decision-inputs-lint.js --config <path> [--update-baseline|--report]');
  const configPath = path.resolve(requested);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const configDir = path.dirname(configPath);
  const projectRoot = path.resolve(configDir, config.projectRoot || '..');
  const baselinePath = path.resolve(configDir, config.baselinePath || 'memory-decision-inputs-baseline.json');
  const maxNewRegionOccurrences = Number.isFinite(config.maxNewRegionOccurrences)
    ? config.maxNewRegionOccurrences
    : DEFAULT_MAX_NEW_REGION_OCCURRENCES;
  const targets = Array.isArray(config.targets) ? config.targets : [];
  return { config, projectRoot, baselinePath, maxNewRegionOccurrences, targets };
}

// Extracts a single top-level `function NAME(...) { ... }` /
// `async function NAME(...) { ... }` body by brace-depth matching. Sufficient for the
// two named server.js regions this lint scopes to; not a general-purpose JS parser.
function extractFunctionBody(source, name) {
  const pattern = new RegExp(`(?:^|\\n)\\s*(?:async\\s+)?function\\s+${name}\\s*\\([^)]*\\)\\s*\\{`, 'm');
  const match = pattern.exec(source);
  if (!match) return null;
  const open = source.indexOf('{', match.index);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  return null;
}

function regionKey(target) {
  return target.function ? `${target.file}#${target.function}` : target.file;
}

function countMatches(text) {
  const masked = maskNonCode(text);
  const matches = masked.match(PATTERN);
  return matches ? matches.length : 0;
}

function scanTargets({ projectRoot, targets }) {
  const counts = {};
  for (const target of targets) {
    const fullPath = path.join(projectRoot, target.file);
    if (!fs.existsSync(fullPath)) continue;
    const source = readSplitSource(fullPath);
    const key = regionKey(target);
    if (target.function) {
      const body = extractFunctionBody(source, target.function);
      if (body == null) {
        throw new Error(`memory-decision-inputs-lint: could not locate function ${target.function}() in ${target.file}`);
      }
      counts[key] = countMatches(body);
    } else {
      counts[key] = countMatches(source);
    }
  }
  return counts;
}

function readBaseline(file) {
  if (!fs.existsSync(file)) return null;
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (parsed?.version !== 1 || typeof parsed.counts !== 'object') {
    throw new Error(`invalid memory-decision-inputs baseline: ${file}`);
  }
  return parsed;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function checkViolations({ counts, baseline, maxNewRegionOccurrences }) {
  const failures = [];
  const baselineCounts = baseline?.counts || {};
  for (const [region, count] of Object.entries(counts).sort(([a], [b]) => a.localeCompare(b))) {
    if (Object.prototype.hasOwnProperty.call(baselineCounts, region)) {
      const ceiling = Number(baselineCounts[region]);
      if (count > ceiling) {
        failures.push(`${region}: ${count} rssMB/liveRssMB/processTreeRssBytes reads exceeds baseline ceiling ${ceiling} (delta +${count - ceiling})`);
      }
    } else if (count > maxNewRegionOccurrences) {
      failures.push(`${region}: ${count} rssMB/liveRssMB/processTreeRssBytes reads exceeds maxNewRegionOccurrences ${maxNewRegionOccurrences} (not baselined; route through sessionMemoryMB()/MemoryBudgetController.observe(), or run --update-baseline)`);
    }
  }
  return failures;
}

function report({ counts, baseline, maxNewRegionOccurrences }) {
  process.stdout.write('[memory-decision-inputs-lint] inventory\n');
  process.stdout.write(`  maxNewRegionOccurrences: ${maxNewRegionOccurrences}\n`);
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  process.stdout.write(`  total decision-region reads: ${total}\n`);
  for (const [region, count] of Object.entries(counts).sort(([a], [b]) => a.localeCompare(b))) {
    const ceiling = baseline?.counts?.[region];
    const ceilingLabel = Number.isFinite(ceiling) ? ceiling : '-';
    process.stdout.write(`    ${region}: ${count} (baseline ${ceilingLabel})\n`);
  }
}

function updateBaseline({ counts, baseline, baselinePath, maxNewRegionOccurrences }) {
  const nextCounts = { ...(baseline?.counts || {}) };
  const growthErrors = [];
  for (const [region, count] of Object.entries(counts)) {
    const existing = nextCounts[region];
    if (existing === undefined) {
      if (count > maxNewRegionOccurrences) nextCounts[region] = count;
      continue;
    }
    if (count > existing) {
      growthErrors.push(`${region}: current ${count} exceeds baseline ${existing}; --update-baseline only lowers entries`);
      continue;
    }
    nextCounts[region] = count;
  }
  for (const region of Object.keys(nextCounts)) {
    if (!Object.prototype.hasOwnProperty.call(counts, region)) delete nextCounts[region];
  }
  if (growthErrors.length) {
    throw new Error(`baseline update aborted; some entries grew (baseline unchanged):\n  - ${growthErrors.join('\n  - ')}`);
  }
  writeJson(baselinePath, { version: 1, counts: nextCounts });
  return { counts: nextCounts };
}

function main() {
  const args = process.argv.slice(2);
  const modes = ['--update-baseline', '--report'].filter(mode => args.includes(mode));
  if (modes.length > 1) {
    throw new Error(`only one mode may be used at a time: ${modes.join(', ')}`);
  }
  const { projectRoot, baselinePath, maxNewRegionOccurrences, targets } = loadConfig(args);
  const counts = scanTargets({ projectRoot, targets });
  const baseline = readBaseline(baselinePath);

  if (args.includes('--report')) {
    report({ counts, baseline, maxNewRegionOccurrences });
    return;
  }

  if (args.includes('--update-baseline')) {
    const next = updateBaseline({ counts, baseline, baselinePath, maxNewRegionOccurrences });
    process.stdout.write(`[memory-decision-inputs-lint] wrote baseline ${path.relative(projectRoot, baselinePath)} (${Object.keys(next.counts).length} regions)\n`);
    return;
  }

  const failures = checkViolations({ counts, baseline, maxNewRegionOccurrences });
  if (failures.length) {
    process.stderr.write(`[memory-decision-inputs-lint] failed\n  - ${failures.join('\n  - ')}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`[memory-decision-inputs-lint] ok (${Object.keys(counts).length} regions scanned)\n`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[memory-decision-inputs-lint] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  extractFunctionBody,
  countMatches,
  scanTargets,
  checkViolations,
  updateBaseline,
  readBaseline,
  regionKey,
};
