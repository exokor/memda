#!/usr/bin/env node
'use strict';

// tools/privacy-single-engine-lint.js — OSS leak prevention: the one-engine ratchet.
//
// ONE engine. It measured the same job done four times: the term scan is duplicated in four
// consumers and the token-boundary judge three times, and every one of them re-derives its own
// view of the routing's `denyTerms`. This lint is the ratchet that stops a new copy appearing
// while the legacy ones are burned down: it fails when a file outside the engine (tools/privacy/)
// does any of
//
//   (a) calls a spawn/exec-family function with the literal `gitleaks` in its arguments — a
//       second caller of the pinned tool, which must go through tools/privacy/scan.js;
//   (b) reads a `denyTerms` property — a second consumer of the term list, which must come from
//       tools/privacy/policy.js `loadPolicy()`;
//   (c) declares the token-boundary judge a second time -- a matcher function or arrow bound to
//       the boundary name, or a definition of its camel-step helper -- or requires the legacy
//       matcher module (the export's term-match module) instead of the engine's own.
//
// A later layer never weakens an earlier one: the tool pin, the policy and the matcher live
// in exactly one place, so one fix reaches every layer.
//
// LAYOUT: this lint ships in the OSS export too, where the bin directory is renamed `tools/`. The
// engine directory and the allowlist path are therefore DERIVED from packages/shared/repo-root.js
// (binDirName) rather than spelled -- a hard-coded `tools/` named a directory the exported tree does
// not have, and every file it flagged was flagged only for living under `tools/`. The
// allowlist keys are written in the TOOLS spelling (`tools...`, the tree the JSON file is maintained
// in) and are respelled through this tree's bin directory before any comparison (inTreeSpelling),
// so one rename covers both trees and every entry still names exactly one site.
//
// The files still pending migration are named in the SHRINK-ONLY allowlist beside this script
// (tools/privacy-single-engine-lint.allow.json, `privacy-single-engine-lint` in routing.json's own
// terms — it names only file paths and holds no term value). The config records the entry COUNT it
// was created with; the lint FAILS when the list grows past it, so an entry may be removed (the
// file migrated) but never added as a way to pass. A config entry the tree no longer needs is
// reported as stale and does not fail the run — removing it is the reviewable next step. An entry
// naming a file this tree does not carry at all (the export routes the export tooling and `parity/*`
// away) is neither: it is not required to exist here and it is not reported, only counted.
//
// A file under a test directory (tests/, tests-integration/, tests-e2e/, tests-slow/, *.test.js) is
// out of scope: a test may legitimately build a matcher fixture or assert on the term list, and the
// subject of this rule is the production engine, not its witnesses.
//
// Usage:
//   node tools/privacy-single-engine-lint.js [--report]
//   node tools/privacy-single-engine-lint.js --root <dir> [--config <file>]   (fixture testing only)
// Exit 0 clean · 1 violation(s) · 2 usage/infrastructure error.

const fs = require('node:fs');
const path = require('node:path');
const { binDirName, BIN_DIR_CANDIDATES } = require('../packages/shared/repo-root');

const REPO_ROOT = path.resolve(__dirname, '..');
const CONFIG_BASENAME = 'privacy-single-engine-lint.allow.json';
/**
 * This tree's bin-directory NAME (`packages/shared/repo-root.js` probes for it): `bin` in the tools
 * checkout, `tools` in the OSS export, which renames the directory. Derived, never spelled, so
 * neither the engine directory below nor the allowlist path the run reads depends on the layout --
 * the two literals that used to be hard-coded here were the export's whole failure.
 */
const BIN_DIR_NAME = binDirName(__dirname, { root: REPO_ROOT });
/** The engine's own directory: the one place these three things are allowed. */
const ENGINE_DIR = `${BIN_DIR_NAME}/privacy`;
const CODE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.sh']);
const SKIP_DIR_NAMES = new Set(['.git', 'node_modules', 'dist', 'build', 'coverage', '.worktrees']);
const TEST_DIR_SEGMENTS = new Set(['tests', 'tests-integration', 'tests-e2e', 'tests-slow']);
const TEST_FILE_RE = /\.test\.(?:js|mjs|cjs|ts)$/;
/** The spawn-family calls that can launch a process. */
const SPAWN_CALL_RE = /(?:(?:^|[^\w$.])\w+\s*\.\s*)?(spawn|spawnSync|execFile|execFileSync|exec|execSync|fork)\s*\(/;
/** (b) a second consumer of the term list. */
const DENY_TERMS_RE = /\.\s*denyTerms\b|\[\s*['"]denyTerms['"]\s*\]/;
/** (c) the boundary judge defined again, or the legacy matcher module imported. */
const MATCHER_COPY_RES = [
  /function\s+onTokenBoundary\s*\(/,
  /onTokenBoundary\s*=\s*(?:function|\(|async)/,
  /function\s+camelStep\s*\(/,
  /camelStep\s*=\s*(?:function|\(|async)/,
  /(?:require\s*\(\s*|from\s*)['"][^'"]*export\/lib\/term-match['"]/,
  /(?:require\s*\(\s*|from\s*)['"]\.\/term-match['"]/,
];

/** A config or argument this lint refuses to act on (never a silent pass). */
class LintError extends Error {
  constructor(message) {
    super(message);
    this.name = 'LintError';
  }
}

/**
 * Every source file of `root`, relative and sorted: the whole tree with the directories no source
 * lives in pruned -- dot-directories (`.git`, `.scratch`, `.worktrees`), `node_modules`, `dist`,
 * `build`, `coverage`. This is the same filesystem-walk convention every other root lint here uses
 * (tools/layout-literal-lint.js, tools/file-size-lint.js, tools/test-inputs-lint.js), and it is what lets
 * the lint run unchanged on a fixture tree that is not a git repository.
 */
function listFiles(root) {
  return walk(root).sort();
}

function walk(root, rel = '') {
  const out = [];
  for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name.startsWith('.') || SKIP_DIR_NAMES.has(entry.name)) continue;
      out.push(...walk(root, rel ? `${rel}/${entry.name}` : entry.name));
    } else if (entry.isFile()) {
      out.push(rel ? `${rel}/${entry.name}` : entry.name);
    }
  }
  return out;
}

/** The engine's own directory and every test path are outside this rule (see the header). */
function inScope(rel) {
  if (rel === ENGINE_DIR || rel.startsWith(`${ENGINE_DIR}/`)) return false;
  if (TEST_FILE_RE.test(rel)) return false;
  return !rel.split('/').slice(0, -1).some((segment) => TEST_DIR_SEGMENTS.has(segment));
}

/**
 * The source text of the call whose `(` is at `open`, up to its matching `)`. Strings, template
 * literals and comments are skipped, so a `)` inside them cannot end the call early.
 */
function callArguments(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const c = text[i];
    if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      i += 1;
      while (i < text.length) {
        if (text[i] === '\\') i += 1;
        else if (text[i] === quote) break;
        i += 1;
      }
      continue;
    }
    if (c === '/' && text[i + 1] === '/') {
      const end = text.indexOf('\n', i);
      i = end === -1 ? text.length : end;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 1;
      continue;
    }
    if (c === '(') depth += 1;
    else if (c === ')') {
      depth -= 1;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  return text.slice(open + 1);
}

const lineOf = (text, index) => text.slice(0, index).split('\n').length;

/** Every violation this file holds, one per site: `{ rule, line, detail }`. */
function findViolations(rel, text) {
  const violations = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    if (DENY_TERMS_RE.test(lines[i])) {
      violations.push({ rule: 'deny-terms-read', line: i + 1, detail: 'reads a denyTerms list' });
    }
    if (MATCHER_COPY_RES.some((re) => re.test(lines[i]))) {
      violations.push({ rule: 'matcher-copy', line: i + 1, detail: 'defines or imports the term boundary matcher' });
    }
  }
  // (a) is judged on the call's own argument text, not the line: a spawn call may span lines.
  const spawnRe = new RegExp(SPAWN_CALL_RE.source, 'g');
  let match = spawnRe.exec(text);
  while (match !== null) {
    const open = match.index + match[0].length - 1;
    const args = callArguments(text, open);
    if (/\bgitleaks\b/.test(args)) {
      violations.push({
        rule: 'gitleaks-invocation',
        line: lineOf(text, match.index),
        detail: `passes gitleaks to ${match[1]}`,
      });
    }
    match = spawnRe.exec(text);
  }
  return violations.sort((a, b) => (a.line - b.line) || a.rule.localeCompare(b.rule));
}

/**
 * An allowlist entry names a file in the TOOLS spelling (`tools/flag-lint.js`): that is the tree the
 * JSON file is maintained in, and the export maps path literals in CODE only -- a copied JSON keeps
 * its keys. A scanned file, meanwhile, is named with whatever spelling THIS tree uses (`tools/...`
 * in the export). Rewrite a leading bin-directory segment into this tree's name so the two meet.
 *
 * The segment is matched against packages/shared/repo-root.js's own probe list rather than a literal, because
 * a `'tools/'` literal here is itself path-mapped to `'tools/'` by the export -- which would leave
 * every entry naming a directory this tree does not have, the bug this function exists to fix. A key
 * outside the bin directory (`parity/...`) names no bin segment and is left exactly as written.
 */
function inTreeSpelling(key) {
  const [head, ...rest] = key.split('/');
  return BIN_DIR_CANDIDATES.includes(head) ? [BIN_DIR_NAME, ...rest].join('/') : key;
}

/**
 * The shrink-only allowlist. `count` is the number of entries the file was created with; the lint
 * refuses a config that holds more, so passing by appending is never possible. Keys come back in
 * this tree's own spelling (see inTreeSpelling), so every comparison below is layout-free while each
 * entry still names exactly one site.
 */
function readConfig(file) {
  if (!fs.existsSync(file)) return { version: 1, count: 0, allowed: {} };
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new LintError(`${file} is not valid JSON (${error.message})`);
  }
  const raw = parsed && parsed.allowed;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new LintError(`${file} must hold an "allowed" object of { path: reason }`);
  }
  if (!Number.isInteger(parsed.count)) throw new LintError(`${file} must record an integer "count"`);
  const allowed = {};
  for (const [key, reason] of Object.entries(raw)) allowed[inTreeSpelling(key)] = reason;
  return { version: parsed.version === undefined ? 1 : parsed.version, count: parsed.count, allowed };
}

function option(args, name) {
  const index = args.indexOf(name);
  if (index < 0) return null;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) throw new LintError(`${name} needs a value`);
  return value;
}

function main(argv = process.argv.slice(2)) {
  const root = path.resolve(option(argv, '--root') || REPO_ROOT);
  const configPath = path.resolve(option(argv, '--config') || path.join(root, BIN_DIR_NAME, CONFIG_BASENAME));
  const report = argv.includes('--report');
  const config = readConfig(configPath);

  const scanned = listFiles(root).filter((rel) => CODE_EXTENSIONS.has(path.extname(rel)) && inScope(rel));
  const found = [];
  for (const rel of scanned) {
    const text = fs.readFileSync(path.join(root, rel), 'utf8');
    for (const violation of findViolations(rel, text)) found.push({ file: rel, ...violation });
  }

  const allowedCount = Object.keys(config.allowed).length;
  const grew = allowedCount > config.count;
  const offenders = found.filter((violation) => config.allowed[violation.file] === undefined);
  // A "stale" entry is a file that IS in this tree and no longer holds a site -- the reviewable
  // removal. An entry whose file this tree does not carry at all names a site the export routes
  // away (the export tooling, parity/*); there is nothing here to migrate and nothing to remove, so it
  // is neither a failure nor a stale report. The entry COUNT still ratchets, unchanged.
  const stale = Object.keys(config.allowed).filter(
    (file) => !found.some((v) => v.file === file) && fs.existsSync(path.join(root, file)),
  );

  if (report) {
    for (const violation of found) {
      const why = config.allowed[violation.file] === undefined ? 'FAIL' : 'allowed';
      process.stdout.write(`${violation.file}:${violation.line}  ${violation.rule}  ${why}\n`);
    }
    process.stdout.write(`[privacy-single-engine-lint] scanned ${scanned.length} file(s), `
      + `${found.length} site(s), ${allowedCount}/${config.count} allowlist entry(ies)\n`);
  }
  if (stale.length) {
    process.stderr.write(`[privacy-single-engine-lint] ${stale.length} stale allowlist entry(ies) `
      + `(migrated — remove them): ${stale.join(', ')}\n`);
  }
  if (grew) {
    process.stderr.write(`[privacy-single-engine-lint] FAIL: ${configPath} holds ${allowedCount} `
      + `entries, more than the recorded count ${config.count} — the allowlist is SHRINK-ONLY\n`);
    return 1;
  }
  if (offenders.length) {
    process.stderr.write(`[privacy-single-engine-lint] FAIL: ${offenders.length} site(s) outside `
      + `${ENGINE_DIR}/ keep a second engine:\n`);
    for (const violation of offenders) {
      process.stderr.write(`  ${violation.file}:${violation.line}  ${violation.rule}  (${violation.detail})\n`);
    }
    process.stderr.write('  Use tools/privacy/policy.js loadPolicy() for terms and '
      + 'tools/privacy/scan.js for the pinned tool; never a private copy.\n');
    return 1;
  }
  process.stdout.write(`[privacy-single-engine-lint] OK: ${scanned.length} file(s) scanned, `
    + `0 new site(s), ${allowedCount} legacy file(s) still pending (of ${config.count})\n`);
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (error) {
    process.stderr.write(`[privacy-single-engine-lint] ${error.stack || error.message}\n`);
    process.exitCode = 2;
  }
}

module.exports = {
  main, findViolations, listFiles, inScope, readConfig, callArguments,
  REPO_ROOT, ENGINE_DIR, CONFIG_BASENAME,
};
