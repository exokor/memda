#!/usr/bin/env node
'use strict';

// Top-level env-mutation ratchet lint. Companion to
// tools/flag-lint.js / tools/tier-placement-lint.js -- same config/baseline conventions.
//
// `process.env.X = ...` / `delete process.env.X` at MODULE TOP LEVEL (i.e. not
// inside any function body -- before()/beforeEach()/test() callbacks count as
// function bodies) runs the moment the file is require()'d, before node's test
// runner has isolated anything. In a multi-file `node --test` invocation that
// mutation leaks into every OTHER file sharing the same process. Every
// (file, line) not already in the baseline fails; the baseline exists only for
// pre-existing violators, direction is DOWN, never up.
//
// Brace-depth heuristic (no AST dependency, since acorn is only a transitive
// dependency here): a `{` is treated as opening a
// FUNCTION scope if `function` or `=>` appears in the ~120 chars immediately
// before it; otherwise it's a block scope (if/for/try/object/class) that a
// top-level statement can still fall straight through. A match is a violation
// only when no enclosing scope on the stack is a function scope.
//
// Usage:
//   node tools/env-mutation-lint.js --config <path> [--update-baseline|--init-baseline|--report]

const fs = require('node:fs');
const path = require('node:path');
const { maskNonCode } = require('./lib/lint-mask');
const { walk } = require('./classify-test-tier');

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

const LOOKBEHIND = 120;

function isFunctionOpener(masked, braceIndex) {
  const start = Math.max(0, braceIndex - LOOKBEHIND);
  const window = masked.slice(start, braceIndex);
  return /=>\s*$/.test(window) || /\bfunction\b\s*\*?\s*[A-Za-z0-9_$]*\s*\([^()]*\)\s*$/.test(window);
}

// Returns [{line, text}] for every top-level `process.env.X = ...` or
// `delete process.env.X` in the source.
function findTopLevelEnvMutations(source) {
  const masked = maskNonCode(source, { maskComments: true, maskStrings: true, maskRegex: true, maskTemplateRaw: true });
  const stack = []; // true = function scope
  const violations = [];
  const mutationRe = /(?:process\.env\.[A-Za-z0-9_]+\s*=(?!=)|delete\s+process\.env\.[A-Za-z0-9_]+)/g;
  const mutationIndexes = [];
  let m;
  while ((m = mutationRe.exec(masked))) mutationIndexes.push(m.index);

  let nextMutation = 0;
  for (let i = 0; i < masked.length; i += 1) {
    const ch = masked[i];
    if (ch === '{') {
      stack.push(isFunctionOpener(masked, i));
    } else if (ch === '}') {
      stack.pop();
    }
    while (nextMutation < mutationIndexes.length && mutationIndexes[nextMutation] === i) {
      const insideFunction = stack.some(Boolean);
      if (!insideFunction) {
        const line = source.slice(0, i).split('\n').length;
        const lineText = source.split('\n')[line - 1].trim();
        violations.push({ line, text: lineText });
      }
      nextMutation += 1;
    }
  }
  return violations;
}

function loadConfig(args) {
  const requested = option(args, '--config');
  if (!requested) throw new Error('usage: env-mutation-lint.js --config <path> [--update-baseline|--init-baseline|--report]');
  const configPath = path.resolve(requested);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const configDir = path.dirname(configPath);
  const projectRoot = path.resolve(configDir, config.projectRoot || '..');
  const baselinePath = path.resolve(configDir, config.baselinePath || 'test-env-mutation-baseline.json');
  const roots = (config.roots && config.roots.length ? config.roots : ['tests', 'tests-integration', 'tests-e2e']);
  return { config, projectRoot, baselinePath, roots };
}

function scanProject(projectRoot, roots) {
  const results = [];
  for (const rootRel of roots) {
    const rootAbs = path.join(projectRoot, rootRel);
    for (const abs of walk(rootAbs)) {
      const rel = path.relative(projectRoot, abs).split(path.sep).join('/');
      const source = fs.readFileSync(abs, 'utf8');
      const violations = findTopLevelEnvMutations(source);
      if (violations.length) results.push({ file: rel, violations });
    }
  }
  return results.sort((a, b) => a.file.localeCompare(b.file));
}

function readBaseline(file) {
  if (!fs.existsSync(file)) return null;
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (parsed?.version !== 1 || !Array.isArray(parsed.files)) {
    throw new Error(`invalid test-env-mutation baseline: ${file}`);
  }
  return parsed;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function main() {
  const args = process.argv.slice(2);
  const modes = ['--update-baseline', '--init-baseline', '--report'].filter((m) => args.includes(m));
  if (modes.length > 1) throw new Error(`only one mode may be used at a time: ${modes.join(', ')}`);

  const { projectRoot, baselinePath, roots } = loadConfig(args);
  const scan = scanProject(projectRoot, roots);
  const scannedFiles = new Set(scan.map((s) => s.file));

  if (args.includes('--report')) {
    console.log(`[test-env-mutation-lint] ${scan.length} file(s) with top-level process.env mutation:`);
    for (const s of scan) console.log(`  ${s.file} (${s.violations.length}): ${s.violations.map((v) => `L${v.line}`).join(', ')}`);
    return;
  }

  if (args.includes('--init-baseline')) {
    if (fs.existsSync(baselinePath)) {
      throw new Error(`--init-baseline refuses to overwrite an existing baseline: ${path.relative(projectRoot, baselinePath)}`);
    }
    writeJson(baselinePath, { version: 1, files: [...scannedFiles].sort() });
    console.log(`[test-env-mutation-lint] wrote initial baseline (${scannedFiles.size} files) ${path.relative(projectRoot, baselinePath)}`);
    return;
  }

  if (args.includes('--update-baseline')) {
    const existing = readBaseline(baselinePath) || { version: 1, files: [] };
    const existingSet = new Set(existing.files);
    const nextFiles = [...scannedFiles].sort();
    const added = nextFiles.filter((f) => !existingSet.has(f));
    if (added.length) {
      throw new Error(`baseline update aborted; would grow (baseline unchanged): ${added.join(', ')}`);
    }
    writeJson(baselinePath, { version: 1, files: nextFiles });
    console.log(`[test-env-mutation-lint] baseline now ${nextFiles.length} file(s): ${path.relative(projectRoot, baselinePath)}`);
    return;
  }

  const baseline = readBaseline(baselinePath);
  const baselineSet = new Set(baseline ? baseline.files : []);
  const newFiles = [...scannedFiles].filter((f) => !baselineSet.has(f));

  if (newFiles.length) {
    console.error('[test-env-mutation-lint] failed -- new top-level process.env mutation(s) (move into before()/beforeEach()/test(), or add to baseline if pre-existing):');
    for (const f of newFiles) {
      const entry = scan.find((s) => s.file === f);
      console.error(`  - ${f}: ${entry.violations.map((v) => `L${v.line} ${v.text}`).join(' | ')}`);
    }
    process.exitCode = 1;
    return;
  }
  console.log(`[test-env-mutation-lint] ok (${scannedFiles.size} baselined file(s), 0 new)`);
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(`[test-env-mutation-lint] ${err.message}`);
    process.exitCode = 1;
  }
}

module.exports = { findTopLevelEnvMutations, scanProject };
