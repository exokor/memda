#!/usr/bin/env node
'use strict';

// test-data-dir-adoption-lint.
// A test run raw (`node --test`, no hermetic runner) from an agent shell can
// inherit the live `MEMDA_DATA_DIR`, adopt it as its own data dir, and `fs.rmSync` the production brain.
//
// The rule that stops new code from repeating it:
//
//   New code in **/tests*/** may not assign process.env.MEMDA_DATA_DIR / CTM_DATA_DIR's
//   inherited value to a directory it then uses.
//
// The replacement is a test-owned dir (`tools/lib-test-home.js` `tempDataDir(t)`, or an explicit
// `fs.mkdtempSync` the file owns and removes). This lint is the ratchet: it scans every `*.js`
// under the two projects' test tiers and the repository's own `tests/`, and reports three shapes.
//
//   R1 DIRECT ADOPTION   `<ident> = [call(] process.env.(MEMDA|CTM)_DATA_DIR [)]`
//                        -- the inherited dir becomes a local the test then operates on.
//   R2 FALLBACK ADOPTION `process.env.(MEMDA|CTM)_DATA_DIR = process.env.<same> || / ?? ...`
//                        -- the env var is (re)set to a fallback only when unset, so an inherited
//                        live path is silently kept (owner-mutation-domain-routing-gate.test.js:29).
//   R3 INDIRECT ADOPTION `<lhs> = [call(] <saveIdent> [)]` where `<saveIdent>` is a save-named
//                        variable (`/^(prev|previous|saved|orig|original|old)/i`) that THIS FILE
//                        bound from the data-dir env var. This is the incident's exact shape:
//                        `prevDataDir = process.env.MEMDA_DATA_DIR` (a legitimate save) followed by
//                        `dataDir = assertDisposableDataDir(prevDataDir)` (the adoption).
//
// The save/restore pattern itself is NOT a finding ("prev-value save/restore patterns
// excluded by AST shape"): a file that reads the inherited value into a variable and writes it
// back to the same env var (`process.env.X = <ident>`, or `delete process.env.X` under a
// `<ident> == null` guard) is restoring the ambient environment, not adopting a data dir. That
// exclusion is what keeps this lint at the three counted sites instead of every
// env-preserving test in the tree.
//
// EXEMPTION: a line (or the line above it) carrying `// live-data-adoption-ok: <non-empty reason>`
// is skipped -- for a deliberate read of the ambient value (an environment-guard assertion, say)
// that is not adoption. The reason is required.
//
// LIMITS, deliberately: this is a text rule over comment/string-masked lines, not an AST pass. An
// assignment split across lines, or reached through an aliased `require('process').env`, is not
// seen. It is a ratchet against the shapes the incident used, not a proof of absence.
//
// Usage:
//   node tools/test-data-dir-adoption-lint.js [--root <repo>] [--report]
// `--root` defaults to the parent of this file's directory. `--report` prints every finding and
// exits 0; without it a finding exits 1.

const fs = require('node:fs');
const path = require('node:path');
const { maskNonCode } = require('./lib/lint-mask');
const { projectDirs } = require('./lib-repo-layout.js');

// The test tiers the rule covers, per project. The CTM project has no opt-in slow tier; the agent
// project does (packages/agent/tests-slow, soaks and MLX/CUDA runs -- still test code that deletes files).
const CTM_TEST_TIERS = Object.freeze(['tests', 'tests-integration', 'tests-e2e']);
const AGENT_TEST_TIERS = Object.freeze(['tests', 'tests-integration', 'tests-e2e', 'tests-slow']);

// Never walked: dependency trees, and the runners' own output/scratch directories.
const SKIP_DIRS = Object.freeze(new Set(['node_modules', '.git', '.deflake', '.output', '.results']));

const ENV_VAR = '(?:MEMDA|CTM)_DATA_DIR';
const SAVE_IDENT_RE = /^(?:prev|previous|saved|orig|original|old)\w*$/i;
const EXEMPTION_RE = /live-data-adoption-ok:\s*\S/;
// `<ident> = [call(] process.env.X_DATA_DIR [)] ;?` -- the RHS is the env read itself (optionally
// the single argument of one call), so a `path.join(process.env.X_DATA_DIR, 'x')` build is not R1.
const R1_RE = new RegExp(
  `(?<![\\w$.])([A-Za-z_$][\\w$]*)\\s*=(?!=)\\s*(?:[A-Za-z_$][\\w$.]*\\s*\\(\\s*)?process\\.env\\.${ENV_VAR}\\s*\\)?\\s*;?\\s*$`,
);
// `process.env.X_DATA_DIR = [ ( ] process.env.X_DATA_DIR || / ?? ...`
const R2_RE = new RegExp(
  `process\\.env\\.${ENV_VAR}\\s*=(?!=)\\s*\\(?\\s*process\\.env\\.${ENV_VAR}\\s*(?:\\|\\||\\?\\?)`,
);
// `<lhs> = [call(] <ident> [)] ;?` -- the whole RHS, so a member read or a longer expression is out.
const R3_RE = /^(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*=(?!=)\s*(?:([A-Za-z_$][\w$.]*)\s*\(\s*)?([A-Za-z_$][\w$]*)\s*\)?\s*;?\s*$/;
// The save half of save/restore: `<ident> = [call(] process.env.X_DATA_DIR [)] ;?`
const SAVE_RE = new RegExp(
  `^(?:(?:const|let|var)\\s+)?([A-Za-z_$][\\w$]*)\\s*=(?!=)\\s*(?:[A-Za-z_$][\\w$.]*\\s*\\(\\s*)?process\\.env\\.${ENV_VAR}\\s*\\)?\\s*;?\\s*$`,
);

function escapeRe(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The test-tier directories to walk, resolved through the layout table (never a directory literal). */
function scanRoots(root) {
  const dirs = projectDirs(root);
  const roots = [];
  for (const tier of CTM_TEST_TIERS) {
    if (dirs.ctm) roots.push(path.join(root, dirs.ctm, tier));
  }
  for (const tier of AGENT_TEST_TIERS) {
    if (dirs['memda']) roots.push(path.join(root, dirs['memda'], tier));
  }
  roots.push(path.join(root, 'tests'));
  return roots.filter((dir) => fs.existsSync(dir));
}

/** Every `*.js` file under `dir`, skipping the runner output/scratch directories. */
function walkJs(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out; // expected: a tier directory this tree does not have -- nothing to scan
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJs(full, out);
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

/**
 * The save/restore bookkeeping for one file: which identifiers the file bound from the data-dir
 * env var, and which identifiers the file writes back to it (the restore half). A read whose
 * identifier is restored is the ambient-environment pattern the doc excludes, not adoption.
 */
function environmentBookkeeping(maskedLines) {
  const masked = maskedLines.join('\n');
  const saves = new Map(); // ident -> true
  for (const line of maskedLines) {
    const match = SAVE_RE.exec(line.trim());
    if (match) saves.set(match[1], true);
  }
  const restored = new Set();
  const deletesEnvVar = new RegExp(`delete\\s+process\\.env\\.${ENV_VAR}`).test(masked);
  for (const ident of saves.keys()) {
    const restoreAssign = new RegExp(`process\\.env\\.${ENV_VAR}\\s*=(?!=)\\s*${escapeRe(ident)}\\s*;`).test(masked);
    const nullGuard = new RegExp(`\\b${escapeRe(ident)}\\b\\s*(?:===|==)\\s*(?:undefined|null)`).test(masked);
    if (restoreAssign || (deletesEnvVar && nullGuard)) restored.add(ident);
  }
  return { saves, restored };
}

/**
 * The findings for one source text. `file` is only a display label. Returns
 * `[{ line, rule, text }]`, in ascending line order and R1/R2/R3 order within a line.
 */
function lintSource(text, file = '<source>') {
  const source = String(text ?? '');
  const rawLines = source.split('\n');
  const maskedLines = maskNonCode(source).split('\n');
  const { saves, restored } = environmentBookkeeping(maskedLines);
  const findings = [];

  maskedLines.forEach((maskedLine, index) => {
    const rawLine = rawLines[index] ?? '';
    const previousRawLine = rawLines[index - 1] ?? '';
    if (EXEMPTION_RE.test(rawLine) || EXEMPTION_RE.test(previousRawLine)) return;
    const line = maskedLine.trim();

    const direct = R1_RE.exec(line);
    if (direct && !SAVE_IDENT_RE.test(direct[1]) && !restored.has(direct[1])) {
      findings.push({ line: index + 1, rule: 'R1', text: rawLine.trim() });
    }
    if (R2_RE.test(line)) {
      findings.push({ line: index + 1, rule: 'R2', text: rawLine.trim() });
    }
    const indirect = R3_RE.exec(line);
    if (indirect
      && SAVE_IDENT_RE.test(indirect[3])
      && saves.has(indirect[3])
      && !/^process\.env\./.test(indirect[1])) {
      findings.push({ line: index + 1, rule: 'R3', text: rawLine.trim() });
    }
  });

  return findings.map((finding) => ({ ...finding, file }));
}

/** Every finding under `root`, over the given `files` (absolute or root-relative) or the walk. */
function scan({ root = path.resolve(__dirname, '..'), files = null } = {}) {
  const absolute = files && files.length
    ? files.map((file) => path.resolve(root, file))
    : scanRoots(root).flatMap((dir) => walkJs(dir));
  const findings = [];
  for (const file of absolute) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue; // a path git knows but the work tree no longer has
    }
    for (const finding of lintSource(text, path.relative(root, file))) findings.push({ ...finding, file: path.relative(root, file) });
  }
  return findings;
}

function parseArgs(argv) {
  const opts = { root: path.resolve(__dirname, '..'), report: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') opts.root = path.resolve(argv[++i]);
    else if (arg === '--report') opts.report = true;
    else throw new Error(`test-data-dir-adoption-lint: unknown argument ${arg}`);
  }
  return opts;
}

function main(argv) {
  const opts = parseArgs(argv);
  const findings = scan({ root: opts.root });
  for (const finding of findings) console.log(`${finding.file}:${finding.line} ${finding.rule} ${finding.text}`);
  if (opts.report) {
    console.log(`[test-data-dir-adoption-lint] ${findings.length} finding(s)`);
    return 0;
  }
  if (findings.length > 0) {
    console.error(`[test-data-dir-adoption-lint] FAIL ${findings.length} inherited-data-dir adoption site(s); own a temp dir (tools/lib-test-home.js tempDataDir) or add "// live-data-adoption-ok: <reason>" for a deliberate read`);
    return 1;
  }
  console.log('[test-data-dir-adoption-lint] OK');
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { lintSource, scan, scanRoots, walkJs, parseArgs, R1_RE, R2_RE, R3_RE, SAVE_IDENT_RE, EXEMPTION_RE };
