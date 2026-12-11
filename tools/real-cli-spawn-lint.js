#!/usr/bin/env node
'use strict';

// Real-CLI spawn ratchet lint. Companion to tools/dynamic-require-lint.js -- same
// acorn loading, same CLI shape (--report / --update-baseline [--allow-grow] / --root),
// same shrink-only baseline contract, same writeJson -- but the site it counts is a
// process spawn of the REAL `claude`, `codex`, `gh` or `gemini` executable from test
// or probe code.
//
// Why: test/probe code that spawned the real CLI with an inherited env
// started real GitHub and claude.ai logins. The known runners were fixed;
// this lint stops a NEW file from reintroducing the pattern, while freezing
// the known remaining sites as a shrink-only baseline
// (lint/real-cli-spawn-baseline.json -- an isolated-commit sensitive file).
//
// A site is a CallExpression whose callee is an Identifier or a MemberExpression
// property named spawn / spawnSync / execFile / execFileSync / exec / execSync / fork
// (so `pty.spawn` counts) AND whose first argument resolves to the name of one of
// claude / codex / gh / gemini -- either as the basename of its first whitespace-separated
// token, or (for the shell-string forms exec / execSync) as the basename of ANY
// whitespace-separated token. "Resolves" means:
//   * a string Literal or an expression-less TemplateLiteral;
//   * an Identifier bound ANYWHERE in the same file by a `const`/`let`/`var` declarator
//     whose init is such a literal (`const CODEX = '/opt/homebrew/bin/codex'; spawn(CODEX)`)
//     -- if one name has several such bindings, the site counts when ANY of them names a
//     real CLI;
//   * a `||` / `??` LogicalExpression where either side is such a literal or such an
//     identifier (`spawn(process.env.CODEX_BIN || 'codex', ...)`).
// No scope analysis, no object-property or interprocedural resolution.
//
// KNOWN GAP (out of scope): a program name reached through an object
// property or a function return (`pty.spawn(setup.command, ...)`,
// packages/ctm/tests/manual/agent-web-plan-real-cli.js:145) is still invisible.
//
// A SANCTIONED file is one whose source requires/imports sandbox-cli-env or
// login-tripwire: by construction it builds its child env from
// packages/shared/sandbox-cli-env.js buildSandboxCliEnv (and attaches
// packages/ctm/lib/login-tripwire.js to a PTY), so its sites count 0.
//
// Usage:
//   node tools/real-cli-spawn-lint.js [--report]
//   node tools/real-cli-spawn-lint.js --update-baseline [--allow-grow]
//   node tools/real-cli-spawn-lint.js --root <path> ...  (fixture testing only, tests-integration/real-cli-spawn-lint.test.js)

const fs = require('node:fs');
const { readLintSource } = require('./lib/a4-virtual');
const path = require('node:path');
const graphLib = require('./test-impact-graph');

const REPO_ROOT = path.resolve(__dirname, '..');
const BASELINE_PATH = path.join(REPO_ROOT, 'lint', 'real-cli-spawn-baseline.json');

// The scanned roots: the test/probe trees of all three projects plus the runtime bin trees, which hold the
// dev-tool spawns (`packages/ctm/bin/claude-live-fidelity-capture.js`,
// `tools/sandbox-cli.js`, `packages/ctm/bin/context-budget.js`) and the opt-in
// `tests-slow/` probes. The runtime entries are expected to be SANCTIONED (they were given
// the sandbox env); they are scanned so a new one cannot appear unnoticed.
const SCAN_ROOTS = Object.freeze([
  'tests',
  'tests-integration',
  'tests-e2e',
  'packages/ctm/tests',
  'packages/ctm/tests-integration',
  'packages/ctm/tests-e2e',
  'packages/ctm/tests-slow',
  'packages/ctm/scripts',
  'packages/ctm/bin',
  'packages/agent/tests',
  'packages/agent/tests-integration',
  'packages/agent/tests-e2e',
  'packages/agent/bin',
  'packages/installer/tests',
  'packages/installer/tests-integration',
  'tools',
]);

// Fixture trees hold intentional spawn targets (fake CLIs, captured transcripts) -- they
// are inputs to a test, not test code. `.results` is local residue; node_modules is never
// source. (tools/test-impact-graph.js's own walker already drops dot-directories and
// node_modules; `fixtures` and `.results` are this lint's extra scope rule.)
const SKIP_DIR_NAMES = Object.freeze(new Set(['node_modules', 'fixtures', '.results']));

// The four real interactive CLIs whose login flow is the incident: invoking
// any of them is the thing this ratchet counts, regardless of the caller's env.
const REAL_CLI_NAMES = Object.freeze(new Set(['claude', 'codex', 'gh', 'gemini']));

// Process-creating callee names. `exec`/`execSync` take a shell STRING, so their whole
// first argument is tokenized; every other form takes argv, whose argv[0] is the program.
const SPAWN_CALLEE_NAMES = Object.freeze(new Set([
  'spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork',
]));
const SHELL_STRING_CALLEE_NAMES = Object.freeze(new Set(['exec', 'execSync']));

const JS_EXTENSIONS = Object.freeze(['.js', '.mjs', '.cjs']);

// Specifiers that sanction a file: requiring the sandbox env builder or the PTY tripwire
// IS the fix, so those files are structurally incapable of spawning a real CLI bare.
// (suffix match, so every relative form -- '../../shared/sandbox-cli-env', './lib/
// login-tripwire.js' -- is covered.)
const SANCTIONING_SPECIFIER_SUFFIXES = Object.freeze([
  'sandbox-cli-env', 'sandbox-cli-env.js',
  'login-tripwire', 'login-tripwire.js',
]);

function readBaseline(file) {
  if (!fs.existsSync(file)) return { version: 1, files: {} };
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (parsed?.version !== 1 || typeof parsed.files !== 'object' || parsed.files === null || Array.isArray(parsed.files)) {
    throw new Error(`invalid real-cli-spawn baseline: ${file}`);
  }
  return parsed;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

// acorn is the CTM package's dependency, not this project's, so it must be resolved
// the way CTM would resolve it. The nested
// `require(require.resolve('acorn', { paths: [<repo>/packages/ctm] }))` idiom the
// sibling lints use reads as a dynamic require to tools/test-impact-graph.js's text scan
// (its argument is not a bare literal), so this file would need a declared site in
// tests/dynamic-requires.json. A require rooted at CTM's package.json is the same
// resolution without that site.
const acornFromCtm = require('node:module').createRequire(path.join(__dirname, '..', 'packages', 'ctm', 'package.json'));
let acornModule = null;

function loadAcorn() {
  if (acornModule === null) acornModule = acornFromCtm('acorn');
  return acornModule;
}

// Same module/script parse fallback as tools/dynamic-require-lint.js's dynamicSiteLines: a
// file that parses as neither yields no sites (a scan failure, never a silent pass with
// sites hidden -- the file simply carries no site locations).
function parse(source) {
  const acorn = loadAcorn();
  try {
    return acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true, locations: true });
  } catch {
    /* expected: a CJS file is not a module; the script parse below is the real attempt */
    try {
      return acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true, allowReturnOutsideFunction: true, locations: true });
    } catch {
      /* expected: unparsable source -- it carries no site locations (see the comment above) */
      return null;
    }
  }
}

function walk(node, visit) {
  if (!node || typeof node.type !== 'string') return;
  visit(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) value.forEach((child) => walk(child, visit));
    else if (value && typeof value.type === 'string') walk(value, visit);
  }
}

function stringLiteralValue(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) {
    const quasi = node.quasis[0];
    return typeof quasi?.value?.cooked === 'string' ? quasi.value.cooked : quasi?.value?.raw ?? null;
  }
  return null;
}

function tokenBasenames(value) {
  return String(value).split(/\s+/).filter(Boolean).map((token) => path.basename(token));
}

function namesRealCli(value) {
  const tokens = tokenBasenames(value);
  return tokens.length > 0 && REAL_CLI_NAMES.has(tokens[0]);
}

function anyTokenNamesRealCli(value) {
  return tokenBasenames(value).some((token) => REAL_CLI_NAMES.has(token));
}

function memberPropertyName(node) {
  if (node.computed) return node.property?.type === 'Literal' && typeof node.property.value === 'string' ? node.property.value : null;
  return node.property?.type === 'Identifier' ? node.property.name : null;
}

function calleeName(node) {
  if (!node) return null;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression') return memberPropertyName(node);
  return null;
}

// Every `const`/`let`/`var NAME = <string literal>` declarator in the file, any scope, as
// name -> [{ value, text }] (text = the init's source text, for the report). One name bound
// to several literals keeps every distinct value: the site counts when ANY of them names a
// real CLI, so a shadowing rebind cannot hide a spawn.
function collectLiteralBindings(ast, source) {
  const bindings = new Map();
  walk(ast, (node) => {
    if (node.type !== 'VariableDeclarator' || node.id?.type !== 'Identifier' || !node.init) return;
    const value = stringLiteralValue(node.init);
    if (value === null) return;
    const entries = bindings.get(node.id.name) || [];
    if (!entries.some((entry) => entry.value === value)) {
      entries.push({ value, text: source.slice(node.init.start, node.init.end) });
    }
    bindings.set(node.id.name, entries);
  });
  return bindings;
}

// Every literal a first argument could evaluate to: the literal itself, an identifier bound
// to one in this file, or both sides of a `||`/`??` fallback. Empty = not a program name we
// can read (a member expression, a call, a template with expressions, ...).
function resolvedArgCandidates(node, bindings, source) {
  const direct = stringLiteralValue(node);
  if (direct !== null) return [{ value: direct, text: source.slice(node.start, node.end) }];
  if (node?.type === 'Identifier') return bindings.get(node.name) || [];
  if (node?.type === 'LogicalExpression' && (node.operator === '||' || node.operator === '??')) {
    return [...resolvedArgCandidates(node.left, bindings, source), ...resolvedArgCandidates(node.right, bindings, source)];
  }
  return [];
}

function isRealCliCall(callee, candidates) {
  const shellString = SHELL_STRING_CALLEE_NAMES.has(callee);
  return candidates.find((candidate) => (shellString ? anyTokenNamesRealCli(candidate.value) : namesRealCli(candidate.value))) || null;
}

/**
 * One parse per file, feeding BOTH answers. `{ sites, sanctioned }`, or null when the
 * source parses as neither a module nor a script (then it carries no site locations).
 * `sites` are [{ line, callee, arg }] in source order; `arg` is the first argument's source
 * text, or `NAME=<binding text>` when the program name came from an identifier binding.
 */
function analyze(source) {
  const ast = parse(source);
  if (!ast) return null;
  const bindings = collectLiteralBindings(ast, source);
  const sites = [];
  let sanctioned = false;
  walk(ast, (node) => {
    let specifier = null;
    if (node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') {
      specifier = typeof node.source?.value === 'string' ? node.source.value : null;
    } else if (node.type === 'CallExpression' && node.callee?.type === 'Identifier' && node.callee.name === 'require') {
      specifier = typeof node.arguments[0]?.value === 'string' ? node.arguments[0].value : null;
    }
    if (specifier !== null && SANCTIONING_SPECIFIER_SUFFIXES.some((suffix) => specifier.endsWith(suffix))) sanctioned = true;

    if (node.type !== 'CallExpression') return;
    const name = calleeName(node.callee);
    if (!name || !SPAWN_CALLEE_NAMES.has(name)) return;
    const firstArgument = node.arguments[0];
    if (!firstArgument) return;
    const matched = isRealCliCall(name, resolvedArgCandidates(firstArgument, bindings, source));
    if (!matched) return;
    sites.push({
      line: node.loc.start.line,
      callee: source.slice(node.callee.start, node.callee.end),
      arg: firstArgument.type === 'Identifier' ? `${firstArgument.name}=${matched.text}` : source.slice(firstArgument.start, firstArgument.end),
    });
  });
  sites.sort((a, b) => a.line - b.line);
  return { sites, sanctioned };
}

/**
 * Pure scanner: every real-CLI spawn site in `source`, as [{ line, callee, arg }] in source
 * order.
 */
function realCliSpawnSites(source) {
  return analyze(source)?.sites ?? [];
}

/**
 * True when `source` requires/imports the sanctioned sandbox environment builder or the
 * PTY login tripwire (AST specifiers only -- a mention inside a comment or a string is
 * not a require).
 */
function isSanctioned(source) {
  return analyze(source)?.sanctioned === true;
}

function hasSkippedSegment(relPath) {
  return relPath.split('/').some((segment) => SKIP_DIR_NAMES.has(segment));
}

// Reuses tools/test-impact-graph.js's own discovery (git ls-files in a real worktree, with
// the same skip rules and fail-closed disappearance behavior; a physical walk for a fixture
// root), so an untracked scratch file is ignored and this lint's file set cannot drift from
// the planner's.
function listScannedFiles(rootDir) {
  return graphLib.listRootFiles(rootDir, SCAN_ROOTS)
    .filter((file) => JS_EXTENSIONS.includes(path.extname(file.absPath)))
    .filter((file) => !hasSkippedSegment(file.relPath))
    .sort((a, b) => a.relPath.localeCompare(b.relPath));
}

// relPath -> { count, sites } for every file with at least one UNsanctioned site.
function scan(rootDir) {
  const perFile = new Map();
  for (const file of listScannedFiles(rootDir)) {
    let source;
    try {
      source = readLintSource(file.absPath);
    } catch {
      /* expected: a file that vanished mid-scan carries no site; git discovery owns the fail-closed path */
      continue;
    }
    const analysis = analyze(source); // one parse per file, both answers
    if (!analysis || analysis.sanctioned) continue;
    if (analysis.sites.length > 0) perFile.set(file.relPath, { count: analysis.sites.length, sites: analysis.sites });
  }
  return perFile;
}

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

const REMEDY = 'build the child env with packages/shared/sandbox-cli-env.js buildSandboxCliEnv (and attach packages/ctm/lib/login-tripwire.js to a PTY), or spawn a fixture executable by absolute path';

function main() {
  const args = process.argv.slice(2);
  const modes = ['--update-baseline', '--report'].filter((mode) => args.includes(mode));
  if (modes.length > 1) throw new Error(`only one mode may be used at a time: ${modes.join(', ')}`);

  // --root is for fixture testing only (tests-integration/real-cli-spawn-lint.test.js);
  // the gate always runs this with no args, scanning REPO_ROOT.
  const root = option(args, '--root') ? path.resolve(option(args, '--root')) : REPO_ROOT;
  const baselinePath = root === REPO_ROOT ? BASELINE_PATH : path.join(root, 'lint', 'real-cli-spawn-baseline.json');
  const perFile = scan(root);

  if (args.includes('--report')) {
    console.log(`[real-cli-spawn-lint] ${perFile.size} file(s) with an unsanctioned real-CLI spawn site:`);
    for (const [file, entry] of [...perFile].sort()) {
      for (const site of entry.sites) console.log(`  ${file}:${site.line} ${site.callee}(${site.arg}, ...)`);
    }
    return;
  }

  if (args.includes('--update-baseline')) {
    const next = { version: 1, files: {} };
    for (const [file, entry] of perFile) next.files[file] = entry.count;
    // No baseline file yet == bootstrapping the ratchet, not a growth (there is nothing
    // to have grown from). Once the file exists, every later --update-baseline is
    // shrink-only against it (same contract as tools/dynamic-require-lint.js).
    const exists = fs.existsSync(baselinePath);
    const previous = exists ? readBaseline(baselinePath) : { version: 1, files: {} };
    const grown = exists
      ? Object.entries(next.files).filter(([file, count]) => count > (previous.files[file] || 0))
      : [];
    if (grown.length && !args.includes('--allow-grow')) {
      console.error('[real-cli-spawn-lint] --update-baseline refuses to grow the baseline:');
      for (const [file, count] of grown) console.error(`  ${file}: ${previous.files[file] || 0} -> ${count}`);
      console.error('  pass --allow-grow if this growth is deliberate and reviewed.');
      process.exitCode = 1;
      return;
    }
    writeJson(baselinePath, next);
    console.log(`[real-cli-spawn-lint] wrote baseline (${Object.keys(next.files).length} file(s)) ${path.relative(root, baselinePath)}`);
    return;
  }

  // Default: enforce.
  const baseline = readBaseline(baselinePath);
  const offenders = [];
  for (const [file, entry] of [...perFile].sort()) {
    const allowed = baseline.files[file] || 0;
    if (entry.count > allowed) offenders.push({ file, entry, allowed });
  }

  // Stale ceiling: a baseline entry the current tree no longer justifies (the file was
  // converted or deleted). Never a failure -- the ceiling only ever ratchets down, and
  // regenerating it is an isolated commit of its own.
  for (const [file, allowed] of Object.entries(baseline.files).sort()) {
    const current = perFile.get(file)?.count ?? 0;
    if (current < allowed) {
      console.log(`[real-cli-spawn-lint] WARN stale baseline entry ${file} (${allowed} > ${current}): regenerate with --update-baseline in its own commit`);
    }
  }

  if (offenders.length) {
    console.error(`[real-cli-spawn-lint] FAIL: ${offenders.length} file(s) exceed their real-CLI spawn baseline:`);
    for (const offender of offenders) {
      for (const site of offender.entry.sites) console.error(`  ${offender.file}:${site.line}`);
      console.error(`    ${offender.entry.count} site(s), baseline allows ${offender.allowed}. Remedy: ${REMEDY}.`);
    }
    process.exitCode = 1;
    return;
  }
  const total = [...perFile.values()].reduce((sum, entry) => sum + entry.count, 0);
  console.log(`[real-cli-spawn-lint] OK: ${total} pre-existing real-CLI spawn site(s) in ${perFile.size} file(s) within baseline, 0 new.`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`[real-cli-spawn-lint] ${error.stack || error.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  realCliSpawnSites,
  isSanctioned,
  analyze,
  scan,
  listScannedFiles,
  readBaseline,
  SCAN_ROOTS,
  REPO_ROOT,
  BASELINE_PATH,
};
