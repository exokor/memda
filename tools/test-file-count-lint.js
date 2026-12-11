#!/usr/bin/env node
'use strict';

// Test-file-count ratchet lint. Companion to
// tools/env-mutation-lint.js / tools/tier-placement-lint.js -- same CLI shape.
//
// Caps the number of *.test.js files per tier so growth happens by adding a
// test() to an existing file (keeping per-file startup/teardown overhead down)
// rather than by proliferating new files. A ledger may carry a per-tier
// "headroom": { <tier>: N } of slack above the count; a missing object or tier
// means 0. --update-baseline only LOWERS a ceiling, to count + headroom (a file
// was deleted/merged); RAISING one is a deliberate, isolated
// one-line-reason commit to the count + headroom value this tool prints in the
// failure line, not something this tool does for you.
//
// Usage:
//   node tools/test-file-count-lint.js --config <baselinePath> [--init-baseline|--update-baseline|--report]

const fs = require('node:fs');
const path = require('node:path');

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function countTestFiles(dir, glob) {
  const suffix = glob.startsWith('*') ? glob.slice(1) : glob;
  let count = 0;
  const walk = (current) => {
    if (!fs.existsSync(current)) return;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(suffix)) count += 1;
    }
  };
  walk(dir);
  return count;
}

function loadConfig(args) {
  const requested = option(args, '--config');
  if (!requested) throw new Error('usage: test-file-count-lint.js --config <baselinePath> [--update-baseline|--init-baseline|--report]');
  const baselinePath = path.resolve(requested);
  const configDir = path.dirname(baselinePath);
  const projectRoot = path.resolve(configDir, '..');
  return { baselinePath, projectRoot };
}

function readBaseline(file) {
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function scanCounts(projectRoot, tiers, glob) {
  const counts = {};
  for (const tier of tiers) {
    counts[tier] = countTestFiles(path.join(projectRoot, tier), glob);
  }
  return counts;
}

// Per-tier slack above the count. A missing headroom object or tier means 0, so
// an old-format file behaves exactly as before. A present value must be a
// non-negative integer.
function headroomFor(existing, tier) {
  const value = existing && existing.headroom ? existing.headroom[tier] : undefined;
  if (value === undefined) return 0;
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`headroom.${tier} must be a non-negative integer (got ${JSON.stringify(value)})`);
  }
  return value;
}

function main() {
  const args = process.argv.slice(2);
  const modes = ['--update-baseline', '--init-baseline', '--report'].filter((m) => args.includes(m));
  if (modes.length > 1) throw new Error(`only one mode may be used at a time: ${modes.join(', ')}`);

  const { baselinePath, projectRoot } = loadConfig(args);
  const existing = readBaseline(baselinePath);
  const glob = (existing && existing.glob) || '*.test.js';
  const tiers = existing ? Object.keys(existing.ceilings || {}) : ['tests', 'tests-integration', 'tests-e2e'];
  const counts = scanCounts(projectRoot, tiers, glob);

  if (args.includes('--report')) {
    console.log('[test-file-count] current counts:');
    for (const tier of tiers) console.log(`  ${tier}: ${counts[tier]}`);
    return;
  }

  if (args.includes('--init-baseline')) {
    if (fs.existsSync(baselinePath)) {
      throw new Error(`--init-baseline refuses to overwrite an existing baseline: ${path.relative(projectRoot, baselinePath)}`);
    }
    writeJson(baselinePath, { ceilings: counts, glob });
    console.log(`[test-file-count] wrote initial baseline ${path.relative(projectRoot, baselinePath)}: ${JSON.stringify(counts)}`);
    return;
  }

  if (args.includes('--update-baseline')) {
    if (!existing) throw new Error(`no existing baseline to update: ${path.relative(projectRoot, baselinePath)}`);
    const raiseErrors = [];
    const nextCeilings = { ...existing.ceilings };
    for (const tier of tiers) {
      const count = counts[tier];
      const currentCeiling = existing.ceilings[tier];
      if (count > currentCeiling) {
        raiseErrors.push(`${tier}: current count ${count} exceeds ceiling ${currentCeiling}; --update-baseline only lowers ceilings`);
        continue;
      }
      nextCeilings[tier] = Math.min(currentCeiling, count + headroomFor(existing, tier));
    }
    if (raiseErrors.length) {
      throw new Error(`baseline update aborted; would raise ceiling(s) (baseline unchanged):\n  - ${raiseErrors.join('\n  - ')}`);
    }
    writeJson(baselinePath, { ...existing, ceilings: nextCeilings, glob });
    console.log(`[test-file-count] baseline updated ${path.relative(projectRoot, baselinePath)}: ${JSON.stringify(nextCeilings)}`);
    return;
  }

  if (!existing) throw new Error(`no baseline found: ${path.relative(projectRoot, baselinePath)} (run --init-baseline)`);
  const failures = [];
  const notes = [];
  for (const tier of tiers) {
    const ceiling = existing.ceilings[tier];
    const count = counts[tier];
    const headroom = headroomFor(existing, tier);
    if (count > ceiling) {
      failures.push(`[test-file-count] ${tier}: ${count} files > ceiling ${ceiling} -- add a test() to an existing file, or raise ceilings.${tier} to ${count + headroom} (count ${count} + headroom ${headroom}) in its own isolated commit with a one-line reason`);
    } else if (ceiling - count > headroom) {
      notes.push(`[test-file-count] note: ${tier} ceiling ${ceiling} is ${ceiling - count} above count ${count} (headroom ${headroom}) -- --update-baseline tightens it to ${count + headroom} (isolated commit)`);
    }
  }
  if (failures.length) {
    for (const line of failures) console.error(line);
    process.exitCode = 1;
    return;
  }
  for (const line of notes) console.log(line);
  console.log(`[test-file-count] ok (${tiers.map((t) => `${t}=${counts[t]}/${existing.ceilings[t]}`).join(', ')})`);
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(`[test-file-count] ${err.message}`);
    process.exitCode = 1;
  }
}

module.exports = { countTestFiles, scanCounts, loadConfig, readBaseline, headroomFor };
