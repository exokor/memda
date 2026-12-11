#!/usr/bin/env node
'use strict';

// Tier-placement ratchet lint. Companion to
// tools/flag-lint.js / tools/file-size-lint.js -- same config/baseline conventions.
//
// A file living in a project's UNIT tier root (tests/) that the classifier
// (tools/classify-test-tier.js) would tag integration or e2e is a placement
// violation: it should have moved to tests-integration/ or tests-e2e/ when the
// tiers were split. Every violator not already in the baseline fails. The
// baseline exists only for genuinely ambiguous files that couldn't be safely
// moved (documented at the call site) -- direction is DOWN, never up.
//
// Usage:
//   node tools/tier-placement-lint.js --config <path> [--update-baseline|--init-baseline|--report]

const fs = require('node:fs');
const path = require('node:path');
const { classifyFile, walk, isSharedPath } = require('./classify-test-tier');
const { maskNonCode } = require('./lib/lint-mask.js');

// Rule: git-spawn-requires-sanitized-env.
// CRITICAL (tools/git-test-env.js): a test that spawns
// its OWN `git` subprocess against a fixture directory, with no explicit `env` (or
// `env: process.env`), inherits ambient GIT_DIR/GIT_WORK_TREE/etc if the parent
// process happens to have them set -- which can silently redirect the command at the
// real repository. This
// rule fails any git spawn in a test file that doesn't route its env through
// tools/git-test-env.js's sanitizedGitEnv(). Unlike the tier-placement baseline above,
// there is NO baseline for this rule (zero baselined exceptions) -- every violator
// must be fixed, not grandfathered.
// Matches only the spawn-FUNCTION NAME + its opening paren -- deliberately does NOT
// require the 'git' string literal argument here, because maskNonCode() (below)
// masks string-literal CONTENTS, and 'git' is itself a string literal in real call
// sites. Matching the function name against the masked text is what correctly
// rejects a false positive inside a comment or an unrelated string (the function
// name itself would be masked away there too); the 'git'-argument check happens
// separately, against the ORIGINAL (unmasked) source, once a real call site is found.
const SPAWN_FN_PATTERN = /\b(?:spawnSync|spawn|execFileSync|execFile|execSync|exec)\s*\(/g;
const GIT_FIRST_ARG_PATTERN = /^\(\s*(['"])git\1/;

function findMatchingParenEnd(source, openParenIndex) {
  let depth = 0;
  for (let i = openParenIndex; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function lineOf(source, index) {
  let line = 1;
  for (let i = 0; i < index && i < source.length; i += 1) {
    if (source[i] === '\n') line += 1;
  }
  return line;
}

// Returns [{file, line, snippet}] for every git-spawn call in `source` whose full
// call expression (from the spawn-function name to its balanced closing paren) does
// not mention sanitizedGitEnv anywhere in its argument list.
function scanGitSpawnViolationsInSource(source, relFile) {
  const masked = maskNonCode(source);
  const violations = [];
  let match;
  SPAWN_FN_PATTERN.lastIndex = 0;
  while ((match = SPAWN_FN_PATTERN.exec(masked)) !== null) {
    const openParenIndex = match.index + match[0].length - 1; // pattern ends at "("
    const closeParenIndex = findMatchingParenEnd(masked, openParenIndex);
    const callEnd = closeParenIndex >= 0 ? closeParenIndex + 1 : match.index + match[0].length;

    // The 'git' first-argument check must run against the ORIGINAL source (the
    // string literal 'git' is masked away in `masked`) -- but only for the
    // paren-and-onward slice, so an unrelated `('git-status')` call whose name
    // happens to end in a spawn-fn substring can't false-match at the wrong offset.
    const argsOriginal = source.slice(openParenIndex, callEnd);
    if (!GIT_FIRST_ARG_PATTERN.test(argsOriginal)) continue;

    // sanitizedGitEnv presence is checked against the MASKED call region, so an
    // occurrence only inside a comment or a string within the call doesn't count.
    const callMasked = masked.slice(match.index, callEnd);
    if (!callMasked.includes('sanitizedGitEnv')) {
      const callExprOriginal = source.slice(match.index, callEnd);
      violations.push({ file: relFile, line: lineOf(source, match.index), snippet: callExprOriginal.split('\n')[0] });
    }
  }
  return violations;
}

// Scans every *.test.js file across ALL tiers (unit + integration + e2e roots -- most
// git-spawning tests live in tests-integration/, not the unit tier) under
// projectRoot for the git-spawn-requires-sanitized-env violation.
function scanGitSpawnViolations(projectRoot) {
  const tierRootNames = ['tests', 'tests-integration', 'tests-e2e', 'tests-slow'];
  const violations = [];
  for (const tierRootName of tierRootNames) {
    const tierRoot = path.join(projectRoot, tierRootName);
    for (const abs of walk(tierRoot)) {
      const rel = path.relative(projectRoot, abs).split(path.sep).join('/');
      const source = fs.readFileSync(abs, 'utf8');
      violations.push(...scanGitSpawnViolationsInSource(source, rel));
    }
  }
  return violations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function loadConfig(args) {
  const requested = option(args, '--config');
  if (!requested) throw new Error('usage: tier-placement-lint.js --config <path> [--update-baseline|--init-baseline|--report]');
  const configPath = path.resolve(requested);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const configDir = path.dirname(configPath);
  const projectRoot = path.resolve(configDir, config.projectRoot || '..');
  const baselinePath = path.resolve(configDir, config.baselinePath || 'test-tier-baseline.json');
  const unitRoot = path.resolve(projectRoot, config.unitRoot || 'tests');
  return { config, projectRoot, baselinePath, unitRoot };
}

function scanViolations(unitRoot, projectRoot) {
  const violations = [];
  for (const abs of walk(unitRoot)) {
    const rel = path.relative(projectRoot, abs).split(path.sep).join('/');
    const relFromRoot = path.relative(unitRoot, abs).split(path.sep).join('/');
    if (isSharedPath(relFromRoot)) continue;
    const result = classifyFile(abs, rel);
    if (result.tier !== 'unit') violations.push(result);
  }
  return violations.sort((a, b) => a.file.localeCompare(b.file));
}

function readBaseline(file) {
  if (!fs.existsSync(file)) return null;
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (parsed?.version !== 1 || !Array.isArray(parsed.files)) {
    throw new Error(`invalid test-tier baseline: ${file}`);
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

  const { projectRoot, baselinePath, unitRoot } = loadConfig(args);
  const violations = scanViolations(unitRoot, projectRoot);

  if (args.includes('--git-spawn-report')) {
    const gitViolations = scanGitSpawnViolations(projectRoot);
    console.log(`[git-spawn-lint] ${gitViolations.length} git spawn(s) without sanitizedGitEnv():`);
    for (const v of gitViolations) console.log(`  ${v.file}:${v.line}  ${v.snippet}`);
    return;
  }

  if (args.includes('--report')) {
    console.log(`[test-tier-lint] ${violations.length} file(s) in unit tier classify as integration/e2e:`);
    for (const v of violations) console.log(`  ${v.file} -> ${v.tier} [${v.signals.join(', ')}]`);
    return;
  }

  if (args.includes('--init-baseline')) {
    if (fs.existsSync(baselinePath)) {
      throw new Error(`--init-baseline refuses to overwrite an existing baseline: ${path.relative(projectRoot, baselinePath)}`);
    }
    writeJson(baselinePath, { version: 1, files: violations.map((v) => v.file) });
    console.log(`[test-tier-lint] wrote initial baseline (${violations.length} entries) ${path.relative(projectRoot, baselinePath)}`);
    return;
  }

  if (args.includes('--update-baseline')) {
    const existing = readBaseline(baselinePath) || { version: 1, files: [] };
    const existingSet = new Set(existing.files);
    const nextFiles = violations.map((v) => v.file);
    const added = nextFiles.filter((f) => !existingSet.has(f));
    if (added.length) {
      throw new Error(`baseline update aborted; would grow (baseline unchanged): ${added.join(', ')}`);
    }
    writeJson(baselinePath, { version: 1, files: nextFiles });
    console.log(`[test-tier-lint] baseline now ${nextFiles.length} entries: ${path.relative(projectRoot, baselinePath)}`);
    return;
  }

  const baseline = readBaseline(baselinePath);
  const baselineSet = new Set(baseline ? baseline.files : []);
  const newViolations = violations.filter((v) => !baselineSet.has(v.file));

  // git-spawn-requires-sanitized-env has NO baseline (zero baselined exceptions).
  // Every existing git spawn in CTM and Memda tests was migrated to sanitizedGitEnv(),
  // so this rule runs unconditionally in the default run and can't regress silently.
  const gitViolations = scanGitSpawnViolations(projectRoot);

  if (newViolations.length || gitViolations.length) {
    if (newViolations.length) {
      console.error('[test-tier-lint] failed -- unit-tier file(s) classify as integration/e2e (move to tests-integration/ or tests-e2e/, or add to baseline if genuinely ambiguous):');
      for (const v of newViolations) console.error(`  - ${v.file} -> ${v.tier} [${v.signals.join(', ')}]`);
    }
    if (gitViolations.length) {
      console.error('[git-spawn-lint] failed -- git spawn(s) without sanitizedGitEnv() (tools/git-test-env.js), no baseline for this rule:');
      for (const v of gitViolations) console.error(`  - ${v.file}:${v.line}  ${v.snippet}`);
    }
    process.exitCode = 1;
    return;
  }
  console.log(`[test-tier-lint] ok (${violations.length} baselined exception(s), 0 new)`);
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(`[test-tier-lint] ${err.message}`);
    process.exitCode = 1;
  }
}

module.exports = { scanViolations, scanGitSpawnViolations, scanGitSpawnViolationsInSource };
