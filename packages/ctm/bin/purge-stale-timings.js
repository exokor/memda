#!/usr/bin/env node
'use strict';

// tests/.timings.json accumulated stale
// "group-stamped" entries: many distinct test files were
// all written with the IDENTICAL (durationMs, finishedAt) pair — a whole tier
// run's total wall-clock time got attributed to every file in it instead of
// each file's own duration, misleading every future "slowest files" diagnosis.
//
// A real per-file entry's (durationMs, finishedAt) pair is essentially unique
// (finishedAt has millisecond resolution and files finish at different times);
// three or more files sharing the exact same pair is the group-stamp bug
// signature, not a coincidence. This script removes exactly those entries and
// leaves every genuine (unique-pair) entry untouched.
//
// memda's tests/.timings.json carries a second, older instrumentation bug:
// a handful of keys are themselves several space-joined file paths (one
// key = "tests/a.test.js tests/b.test.js ... ") with a single duration
// recorded for the whole concurrent batch instead of once per file. No real
// test file path in this repo contains a literal space, so any key
// containing one is unambiguously this legacy batch-key bug, not a file.
//
// Usage: node bin/purge-stale-timings.js [--path <file>] [--dry-run]

const fs = require('node:fs');
const path = require('node:path');

const GROUP_STAMP_MIN_SIZE = 3;

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function findGroupStampedKeys(timings, minSize = GROUP_STAMP_MIN_SIZE) {
  const groups = new Map(); // "durationMs|finishedAt" -> [keys]
  const staleKeys = new Set();
  for (const [key, entry] of Object.entries(timings)) {
    // Legacy space-joined batch key (memda's older instrumentation): no real
    // test file path contains a literal space.
    if (key.includes(' ')) {
      staleKeys.add(key);
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const groupKey = `${entry.durationMs}|${entry.finishedAt}`;
    if (!groups.has(groupKey)) groups.set(groupKey, []);
    groups.get(groupKey).push(key);
  }
  for (const keys of groups.values()) {
    if (keys.length >= minSize) for (const key of keys) staleKeys.add(key);
  }
  return [...staleKeys].sort();
}

function main() {
  const args = process.argv.slice(2);
  const timingsPath = path.resolve(option(args, '--path') || path.join(__dirname, '..', 'tests', '.timings.json'));
  const timings = JSON.parse(fs.readFileSync(timingsPath, 'utf8'));
  const staleKeys = findGroupStampedKeys(timings);

  if (!staleKeys.length) {
    process.stdout.write(`[purge-stale-timings] ${path.relative(process.cwd(), timingsPath)}: no group-stamped entries found\n`);
    return;
  }

  process.stdout.write(`[purge-stale-timings] ${path.relative(process.cwd(), timingsPath)}: ${staleKeys.length} group-stamped entries found\n`);
  for (const key of staleKeys) process.stdout.write(`  - ${key}: ${JSON.stringify(timings[key])}\n`);

  if (args.includes('--dry-run')) return;

  const next = { ...timings };
  for (const key of staleKeys) delete next[key];
  fs.writeFileSync(timingsPath, `${JSON.stringify(next, null, 2)}\n`);
  process.stdout.write(`[purge-stale-timings] removed ${staleKeys.length} entries; ${Object.keys(next).length} remain\n`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[purge-stale-timings] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = { findGroupStampedKeys, GROUP_STAMP_MIN_SIZE };
