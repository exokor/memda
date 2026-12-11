#!/usr/bin/env node
'use strict';

// Dynamic-require ratchet lint. Companion to
// tools/env-mutation-lint.js / tools/tier-placement-lint.js --
// same config/baseline conventions, same CLI shape -- but the counting itself reuses
// tools/test-impact-graph.js's own acorn walk (graphLib.parseFile / loadOrBuildGraph)
// so the lint and the planner can never disagree about what counts as "dynamic".
//
// A dynamic require/import() site is one tools/test-impact-graph.js's static walk
// could not follow (a computed specifier). Undeclared = not covered by an entry
// in tests/dynamic-requires.json (resolves / argument / literalized-away).
// This lint fails when a file's undeclared count exceeds lint/dynamic-require-
// baseline.json's entry for that file (missing entry = 0) -- the baseline only
// ever shrinks (--update-baseline after a removal; the file itself is a
// isolated-commit sensitive file, see tools/check-isolated-commit.js).
//
// Also fails (fail-closed, same contract as the planner) when
// tests/dynamic-requires.json itself is invalid -- a zero-match glob, a missing
// file, or a stale entry (a declared file with zero AST dynamic sites left).
//
// Usage:
//   node tools/dynamic-require-lint.js [--report]
//   node tools/dynamic-require-lint.js --update-baseline [--allow-grow]
//   node tools/dynamic-require-lint.js --root <path> ...  (fixture testing only, tests/dynamic-require-lint.test.js)

const fs = require('node:fs');
const { readLintSource } = require('./lib/a4-virtual');
const path = require('node:path');
const graphLib = require('./test-impact-graph');
const layout = require('./lib-repo-layout');

const REPO_ROOT = path.resolve(__dirname, '..');
const BASELINE_PATH = path.join(REPO_ROOT, 'lint', 'dynamic-require-baseline.json');
// Same scan scope as tools/test-plan.js's buildPlan() (must cover every root the
// planner's graph covers, or a lint pass could hide a site the planner still trips on).
//
// The installer checkout and the installer package are two directories here and ONE in the export
// (`packages/installer`), so their roots are RESOLVED from the layout (tools/lib-repo-layout.js, the
// one table that knows both spellings) instead of being written out: a literal name scans nothing in
// the other tree, and every declaration under it then reads as out-of-root there ([sync] -- the
// two trees disagreed about the same file, and the destination's ratchet went red on a site tools
// never counted). The excluded plugin tree runs its own lints and is not part of this ratchet,
// exactly as before, and the roots the planner's DEFAULT_ROOTS already carries are not repeated.
const layoutDirs = layout.projectDirs();
const PROJECT_ROOTS = [...new Set(Object.values(layoutDirs))]
  .filter((dir) => dir && dir !== layoutDirs['ctm-relay'] && !graphLib.DEFAULT_ROOTS.includes(dir));
const ROOTS = [...graphLib.DEFAULT_ROOTS, 'tests', 'tests-integration', 'storage', ...PROJECT_ROOTS];

function readBaseline(file) {
  if (!fs.existsSync(file)) return { version: 1, files: {} };
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (parsed?.version !== 1 || typeof parsed.files !== 'object' || parsed.files === null || Array.isArray(parsed.files)) {
    throw new Error(`invalid dynamic-require baseline: ${file}`);
  }
  return parsed;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

// Re-walks a single file's AST with location info to report file:line for each
// undeclared dynamic site. graphLib.parseFile deliberately doesn't track
// locations (the planner only ever needs the count) -- this is reporting-only,
// built on the exact same acorn parse/require-detection graphLib uses, so a
// line here can never disagree with graphLib's own dynamicCount for the file.
function dynamicSiteLines(source) {
  const acorn = require(require.resolve('acorn', { paths: [path.join(__dirname, '..', 'packages', 'ctm')] }));
  let ast;
  try {
    ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true, locations: true });
  } catch {
    try {
      ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true, allowReturnOutsideFunction: true, locations: true });
    } catch {
      return []; // scan error -- tools/test-impact-graph.js's own graph already surfaces this separately
    }
  }
  const lines = [];
  function isLiteral(node) { return node?.type === 'Literal' && typeof node.value === 'string'; }
  function isPathJoinDirname(node) {
    if (node?.type !== 'CallExpression' || node.callee.type !== 'MemberExpression') return false;
    const { object, property } = node.callee;
    if (object.type !== 'Identifier' || object.name !== 'path') return false;
    if (!['join', 'resolve'].includes(property.name)) return false;
    // `__dirname`, or the split-file seam's `S.__dirname`.
    const anchor = node.arguments[0];
    const isDirname = (anchor?.type === 'Identifier' && anchor.name === '__dirname')
      || (anchor?.type === 'MemberExpression' && !anchor.computed && anchor.property?.name === '__dirname');
    if (!isDirname) return false;
    return node.arguments.slice(1).every((argument) => isLiteral(argument));
  }
  function isKnownSpecifier(node) { return isLiteral(node) || isPathJoinDirname(node); }
  function visit(node) {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'ImportExpression' && !isLiteral(node.source)) {
      lines.push(node.loc.start.line);
    }
    if (node.type === 'CallExpression') {
      const callee = node.callee;
      // `require(...)`, or the split-file seam `S.__require(...)` -- the split entry's own loader
      // handed to its parts; the impact graph's text scan already
      // counts the seam (`__require(` contains `require(`), so this AST view must agree with it.
      const isSeam = (n) => n.type === 'MemberExpression' && !n.computed && n.property?.name === '__require';
      const isRequire = (callee.type === 'Identifier' && callee.name === 'require') || isSeam(callee);
      const isResolve = callee.type === 'MemberExpression' && callee.property.type === 'Identifier' && callee.property.name === 'resolve'
        && ((callee.object.type === 'Identifier' && callee.object.name === 'require') || isSeam(callee.object));
      if ((isRequire || isResolve) && !isKnownSpecifier(node.arguments[0])) {
        lines.push(node.loc.start.line);
      }
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value.type === 'string') visit(value);
    }
  }
  visit(ast);
  return lines;
}

function scan(rootDir, roots) {
  const files = graphLib.listRootFiles(rootDir, roots).filter((f) => /\.(?:js|mjs|cjs)$/.test(f.absPath));
  const perFile = new Map(); // relPath -> count (only files with undeclared sites)
  const scanErrors = new Map();
  for (const f of files) {
    let source;
    try {
      source = readLintSource(f.absPath);
    } catch (error) {
      scanErrors.set(f.relPath, String(error.code || error.message));
      continue;
    }
    const { dynamicCount, scanError } = graphLib.parseFile(f.relPath, source);
    if (scanError) { scanErrors.set(f.relPath, scanError); continue; }
    if (dynamicCount > 0) perFile.set(f.relPath, dynamicCount);
  }
  return { perFile, scanErrors };
}

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function main() {
  const args = process.argv.slice(2);
  const modes = ['--update-baseline', '--report'].filter((m) => args.includes(m));
  if (modes.length > 1) throw new Error(`only one mode may be used at a time: ${modes.join(', ')}`);

  // --root is for fixture testing only (tests/dynamic-require-lint.test.js) --
  // the gate always runs this with no args, scanning REPO_ROOT.
  const root = option(args, '--root') ? path.resolve(option(args, '--root')) : REPO_ROOT;
  const baselinePath = root === REPO_ROOT ? BASELINE_PATH : path.join(root, 'lint', 'dynamic-require-baseline.json');

  // fail-closed: an invalid tests/dynamic-requires.json is itself a
  // lint failure -- never silently treat every site as declared (or undeclared).
  let graph;
  try {
    ({ graph } = graphLib.loadOrBuildGraph(root, { roots: ROOTS }));
  } catch (error) {
    if (error.code === 'DECLARED_SITES_INVALID') {
      console.error(`[dynamic-require-lint] FAIL: ${error.message}`);
      process.exitCode = 1;
      return;
    }
    throw error;
  }
  // graph.dynamicCounts is already "raw AST count minus every declared file"
  // (tools/test-impact-graph.js applyDeclaredSites) -- reuse it
  // directly so the lint's notion of "undeclared" can never drift from the
  // planner's.
  const undeclared = graph.dynamicCounts;

  if (args.includes('--report')) {
    console.log(`[dynamic-require-lint] ${undeclared.size} file(s) with an undeclared dynamic require/import() site:`);
    for (const [file, count] of [...undeclared].sort()) {
      const source = readLintSource(path.join(root, file));
      const lines = dynamicSiteLines(source);
      console.log(`  ${file} (${count}): ${lines.length ? lines.map((l) => `L${l}`).join(', ') : '(line detection unavailable)'}`);
    }
    return;
  }

  if (args.includes('--update-baseline')) {
    const next = { version: 1, files: {} };
    for (const [file, count] of undeclared) next.files[file] = count;
    // No baseline file yet == bootstrapping the ratchet, not a growth (there is
    // nothing to have grown from). Once a baseline file exists, every later
    // --update-baseline is shrink-only against it.
    const previous = fs.existsSync(baselinePath) ? readBaseline(baselinePath) : { version: 1, files: {} };
    const bootstrapping = !fs.existsSync(baselinePath);
    const grown = bootstrapping ? [] : Object.entries(next.files).filter(([file, count]) => count > (previous.files[file] || 0));
    if (grown.length && !args.includes('--allow-grow')) {
      console.error('[dynamic-require-lint] --update-baseline refuses to grow the baseline (shrink-only):');
      for (const [file, count] of grown) console.error(`  ${file}: ${previous.files[file] || 0} -> ${count}`);
      console.error('  pass --allow-grow if this growth is deliberate and reviewed.');
      process.exitCode = 1;
      return;
    }
    writeJson(baselinePath, next);
    console.log(`[dynamic-require-lint] wrote baseline (${Object.keys(next.files).length} file(s)) ${path.relative(root, baselinePath)}`);
    return;
  }

  // Default: enforce.
  const baseline = readBaseline(baselinePath);
  const offenders = [];
  for (const [file, count] of undeclared) {
    const allowed = baseline.files[file] || 0;
    if (count > allowed) offenders.push({ file, count, allowed });
  }
  offenders.sort((a, b) => a.file.localeCompare(b.file));

  if (offenders.length) {
    console.error(`[dynamic-require-lint] FAIL: ${offenders.length} file(s) exceed their dynamic-require baseline:`);
    for (const offender of offenders) {
      const source = readLintSource(path.join(root, offender.file));
      const lines = dynamicSiteLines(source);
      const locations = lines.length ? lines.map((l) => `${offender.file}:${l}`) : [`${offender.file} (line detection unavailable)`];
      for (const location of locations) console.error(`  ${location}`);
      console.error(`    ${offender.count} undeclared site(s), baseline allows ${offender.allowed}. Declare it in tests/dynamic-requires.json (resolves/argument) or literalize it.`);
    }
    process.exitCode = 1;
    return;
  }
  console.log(`[dynamic-require-lint] OK: ${undeclared.size} pre-existing undeclared file(s) within baseline, 0 new.`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`[dynamic-require-lint] ${error.stack || error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { scan, dynamicSiteLines, readBaseline, ROOTS, REPO_ROOT, BASELINE_PATH };
