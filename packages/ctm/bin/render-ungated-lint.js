#!/usr/bin/env node
'use strict';

// Ungated-render-spec ratchet lint.
//
// Counts the Playwright render spec files under tests/rendering that run in NO
// gated project of tests/rendering/playwright.config.js (every project EXCEPT
// `full`, which inherits the root testMatch = everything and so is not a gate).
// Compares the count to the checked-in baseline and fails when it rises. This
// lint is config-free: no flags besides --print, no process.env reads, no
// separate config file -- it reads the real playwright.config.js and the one
// baseline file directly.
//
// Lowering the baseline is an isolated commit: run with --print to see
// the current ungated file list, edit lint/render-ungated-baseline.json by
// hand, commit it alone.

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_CONFIG_PATH = path.join(__dirname, '..', 'tests', 'rendering', 'playwright.config.js');
const DEFAULT_BASELINE_PATH = path.join(__dirname, '..', 'lint', 'render-ungated-baseline.json');

// Minimal, exact matcher for the string testMatch forms Playwright's config uses
// here today: a literal relative path, or a glob built from '*' / '**' / '?'
// segments. Any other form (RegExp, brace/bracket/negation globs, a non-string
// entry) is a pattern shape this matcher does not understand -- it throws rather
// than silently treating it as non-matching, per the brief.
function compileTestMatchPattern(pattern) {
  if (typeof pattern !== 'string') {
    throw new Error(`render-ungated-lint: unhandled testMatch pattern (not a string): ${String(pattern)}`);
  }
  if (/[{}[\]!()@]/.test(pattern)) {
    throw new Error(`render-ungated-lint: unhandled testMatch glob syntax in pattern: ${pattern}`);
  }
  const clean = pattern.replace(/\\/g, '/');
  let out = '';
  for (let index = 0; index < clean.length; index += 1) {
    const ch = clean[index];
    if (ch === '*' && clean[index + 1] === '*') {
      if (clean[index + 2] === '/') {
        out += '(?:.*/)?';
        index += 2;
      } else {
        out += '.*';
        index += 1;
      }
    } else if (ch === '*') {
      out += '[^/]*';
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${out}$`);
}

function specMatchesAnyPattern(relPath, patterns) {
  return patterns.some(pattern => compileTestMatchPattern(pattern).test(relPath));
}

function loadPlaywrightConfig(configPath) {
  // eslint-disable-next-line global-require, import/no-dynamic-require
  return require(configPath);
}

// Every project except `full` gates its listed spec files. `full` inherits the
// root testMatch (= everything) rather than declaring its own, so it must never
// count as a gate. Any OTHER project that omits testMatch would silently inherit
// the same "matches everything" behavior and make every file look gated -- that
// is a pattern form this lint does not understand either, so it throws instead
// of masking real ungated files.
function collectGatedProjects(config) {
  const projects = Array.isArray(config.projects) ? config.projects : [];
  const gated = [];
  for (const project of projects) {
    if (!project || typeof project.name !== 'string') {
      throw new Error('render-ungated-lint: unhandled project entry (missing name)');
    }
    if (project.name === 'full') continue;
    if (project.testMatch === undefined) {
      throw new Error(`render-ungated-lint: gated project "${project.name}" has no testMatch of its own (would inherit root = everything, unhandled)`);
    }
    const patterns = Array.isArray(project.testMatch) ? project.testMatch : [project.testMatch];
    gated.push({ name: project.name, patterns });
  }
  return gated;
}

function walk(root, current = root, files = []) {
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) walk(root, full, files);
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

function enumerateSpecFiles(testDir, rootPatterns) {
  const patterns = Array.isArray(rootPatterns) ? rootPatterns : [rootPatterns];
  const all = walk(testDir);
  const rel = all.map(file => path.relative(testDir, file).replace(/\\/g, '/'));
  return rel.filter(relPath => specMatchesAnyPattern(relPath, patterns)).sort();
}

// Core analysis, testable without any temp files: pass `specFiles` to skip the
// real directory walk (e.g. the real list plus one synthetic extra file) and/or
// `baseline` to get a pass/fail verdict back in the result.
function analyze({ configPath = DEFAULT_CONFIG_PATH, specFiles, baseline } = {}) {
  const config = loadPlaywrightConfig(configPath);
  const testDir = config.testDir
    ? path.resolve(path.dirname(configPath), config.testDir)
    : path.dirname(configPath);
  const gatedProjects = collectGatedProjects(config);

  const files = specFiles || enumerateSpecFiles(testDir, config.testMatch);

  const gatedBy = new Map(); // relPath -> [project names]
  for (const file of files) {
    const hits = gatedProjects.filter(project => specMatchesAnyPattern(file, project.patterns)).map(project => project.name);
    if (hits.length) gatedBy.set(file, hits);
  }
  const ungated = files.filter(file => !gatedBy.has(file)).slice().sort();

  const result = {
    totalSpecFiles: files.length,
    gatedProjects: gatedProjects.map(project => project.name),
    gatedSpecFiles: gatedBy.size,
    ungatedSpecFiles: ungated.length,
    ungated,
    gatedBy,
  };
  if (baseline !== undefined) {
    result.baseline = baseline;
    result.pass = ungated.length <= baseline;
  }
  return result;
}

function readBaseline(baselinePath) {
  const parsed = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  if (!Number.isInteger(parsed?.ungatedSpecFiles)) {
    throw new Error(`render-ungated-lint: invalid baseline (missing integer ungatedSpecFiles): ${baselinePath}`);
  }
  return parsed;
}

function printReport(result) {
  process.stdout.write(`[render-ungated-lint] gated projects: ${result.gatedProjects.join(', ')}\n`);
  process.stdout.write(`[render-ungated-lint] total spec files: ${result.totalSpecFiles}\n`);
  process.stdout.write(`[render-ungated-lint] ungated spec files (${result.ungatedSpecFiles}):\n`);
  for (const file of result.ungated) process.stdout.write(`    ${file}\n`);
}

function main() {
  const args = process.argv.slice(2);
  const baseline = readBaseline(DEFAULT_BASELINE_PATH);
  const result = analyze({ configPath: DEFAULT_CONFIG_PATH, baseline: baseline.ungatedSpecFiles });

  if (args.includes('--print')) printReport(result);

  if (!result.pass) {
    if (!args.includes('--print')) printReport(result);
    process.stderr.write(`[render-ungated-lint] failed: ${result.ungatedSpecFiles} ungated spec files exceeds baseline ${baseline.ungatedSpecFiles}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`[render-ungated-lint] ok: ${result.ungatedSpecFiles} ungated spec files (baseline ${baseline.ungatedSpecFiles})\n`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[render-ungated-lint] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  DEFAULT_CONFIG_PATH,
  DEFAULT_BASELINE_PATH,
  compileTestMatchPattern,
  specMatchesAnyPattern,
  collectGatedProjects,
  enumerateSpecFiles,
  analyze,
  readBaseline,
};
