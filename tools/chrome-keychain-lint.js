#!/usr/bin/env node
'use strict';

// A lint that keeps every RAW browser
// spawn in this repository on the shared keychain-safe switches, so a throwaway-profile browser
// launched under a redirected HOME can never reach the macOS login keychain (the "Keychain Not
// Found" dialog).
//
// Rules:
//   A file that launches a browser raw (a spawn/spawnSync/execFile/execFileSync/fork call, or
//        the injected `spawnFn(` seam) AND builds its argv with a Chromium launch switch must
//        reference the identifier CHROME_KEYCHAIN_SAFE_ARGS or CHROME_AUTOMATION_ARGS.
//   `ignoreDefaultArgs: true` handed to Playwright/Puppeteer drops the library's own
//        keychain-switch defaults — never allowed.
//   The literal flag text belongs ONLY in packages/shared/chrome-keychain-args.js (the one
//        definition) — every other source file must use the shared constant instead.
//
// Comments and string CONTENTS are masked through the repo's shared masking helper
// (tools/lib/lint-mask.js) — the same one silent-catch-lint / env-mutation-lint use — so a switch
// named only in a comment is never a finding.
//
// STALE-MODE NOTE. The marker list below is a fixed set of Chromium launch switches. A NEW switch
// name that launches a browser without also carrying one of these five would be missed; when such a
// switch is introduced, add it here (and to the fixtures).
//
// Usage:
//   node tools/chrome-keychain-lint.js [--root <dir>]
//     no --root: scan the git-tracked *.js/*.cjs/*.mjs under packages/ and tools/ (the doc set).
//     --root <dir>: walk <dir> (used by the meta-test against tiny fixture trees).

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { maskNonCode, stripComments } = require('./lib/lint-mask');

const REPO_ROOT = path.resolve(__dirname, '..');
const SOURCE_EXTENSIONS = new Set(['.js', '.cjs', '.mjs']);
const SCAN_PREFIXES = ['packages/', 'tools/'];
const EXCLUDED_SEGMENTS = ['/node_modules/', '/public/vendor/'];
const FIXTURE_DIR = 'tests/fixtures/chrome-keychain-lint/';
const ALLOW_PATH = 'lint/chrome-keychain.allow.json';
const SHARED_CONSTANT_FILE = 'packages/shared/chrome-keychain-args.js';
const CONSTANT_IDENTIFIERS = ['CHROME_KEYCHAIN_SAFE_ARGS', 'CHROME_AUTOMATION_ARGS'];

// A raw browser launch: a direct child_process call or the injected `spawnFn(` seam (cdp.js).
const SPAWN_CALL_RE = /\b(?:spawn|spawnSync|execFile|execFileSync|fork)\s*\(|\bspawnFn\s*\(/;

// an array keeps the library's defaults; `true` throws them away, keychain switches included.
const IGNORE_DEFAULT_ARGS_RE = /ignoreDefaultArgs\s*:\s*true/;

// A string literal that IS a Chromium launch switch: it must start with the switch (so switch text
// embedded inside a larger shell script blob is not a launch switch).
const MARKER_SWITCHES = [
  /^--headless(?:=|$)/,
  /^--remote-debugging-port/,
  /^--remote-debugging-pipe/,
  /^--user-data-dir=/,
  /^--screenshot=/,
];

// The exact flag text the shared constant owns. A regex (not a string literal) so this lint
// file does not itself trip K-3.
const KEYCHAIN_FLAG_RE = /^(?:--use-mock-keychain|--password-store=basic)$/;

// The cheap pre-filter over the RAW source (lintSource's fast path). Deliberately wider than the
// rules: any file that could produce a finding mentions one of these, so skipping the rest cannot
// change a verdict.
const TRIGGER_RE = /spawn|fork|execFile|ignoreDefaultArgs|use-mock-keychain|password-store/;

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function toPosix(rel) {
  return String(rel).replace(/\\/g, '/');
}

function isExcluded(rel) {
  if (rel === FIXTURE_DIR.slice(0, -1) || rel.startsWith(FIXTURE_DIR)) return true;
  return EXCLUDED_SEGMENTS.some((segment) => rel.includes(segment));
}

// Test files are exempt from K-3 only (a test may legitimately spell a flag as fixture data)
// K-1 still applies — a test that raw-spawns a browser must use the constant too.
function isTestFile(rel) {
  return /(^|\/)(?:tests|test|tests-integration|tests-e2e|tests-slow|__tests__)\//.test(rel)
    || /\.(?:test|spec)\.[cm]?js$/.test(rel);
}

function lineOf(source, index) {
  return source.slice(0, index).split('\n').length;
}

function walk(dir, root, files = []) {
  if (!fs.existsSync(dir)) return files;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, root, files);
    else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) files.push(full);
  }
  return files;
}

function gitTrackedSources(root) {
  const out = execFileSync('git', ['ls-files', '-z', '--', '*.js', '*.cjs', '*.mjs'], {
    cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  return out.split('\0').filter(Boolean).map(toPosix);
}

// Returns [{ rel, abs }] for the files to scan. Default mode is the doc git-tracked set under
// packages/ and tools/; --root scans a whole tiny tree instead.
function collectFiles(root, scanRoot) {
  if (scanRoot) {
    return walk(scanRoot, scanRoot).map((abs) => ({
      rel: toPosix(path.relative(scanRoot, abs)),
      abs,
    }));
  }
  return gitTrackedSources(root)
    .filter((rel) => SCAN_PREFIXES.some((prefix) => rel.startsWith(prefix)))
    .filter((rel) => !isExcluded(rel))
    .map((rel) => ({ rel, abs: path.join(root, rel) }));
}

// Every string literal in `code` (comments already removed), with its raw content. A shallow
// scanner — it does not re-tokenize JS; lint-mask.js owns comment/string masking, this only reads
// the boundaries of the already-comment-free text.
function stringLiterals(code) {
  const literals = [];
  let index = 0;
  while (index < code.length) {
    const quote = code[index];
    if (quote !== "'" && quote !== '"' && quote !== '`') {
      index += 1;
      continue;
    }
    const start = index;
    let cursor = index + 1;
    let content = '';
    while (cursor < code.length) {
      const char = code[cursor];
      if (char === '\\') {
        content += code[cursor + 1] === undefined ? '' : code[cursor + 1];
        cursor += 2;
        continue;
      }
      if (char === quote) break;
      content += char;
      cursor += 1;
    }
    literals.push({ start, content });
    index = cursor + 1;
  }
  return literals;
}

function hasIdentifier(code, identifier) {
  return new RegExp(`\\b${identifier}\\b`).test(code);
}

// The per-file findings, in rule order. Pure: no fs access.
function lintSource(rel, source) {
  const findings = [];
  if (isExcluded(rel)) return findings;

  // Fast path: masking is the expensive step and no rule can fire without one of its triggers in the
  // raw text — K-1 needs a spawn site (spawn/spawnFn/fork/execFile*), K-2 `ignoreDefaultArgs`, K-3 a
  // keychain flag literal. Files with none of these are decided here, byte-for-byte identically.
  if (!TRIGGER_RE.test(source)) return findings;

  const masked = maskNonCode(source);
  const literalSource = stripComments(source);
  const literals = stringLiterals(literalSource);

  // K-1
  const spawnMatch = SPAWN_CALL_RE.exec(masked);
  if (spawnMatch) {
    const launchLiteral = literals.find((literal) => MARKER_SWITCHES.some((re) => re.test(literal.content)));
    const referencesConstant = CONSTANT_IDENTIFIERS.some((identifier) => hasIdentifier(masked, identifier));
    if (launchLiteral && !referencesConstant) {
      findings.push({
        rule: 'K-1',
        line: lineOf(source, spawnMatch.index),
        message: 'raw browser spawn without CHROME_KEYCHAIN_SAFE_ARGS',
      });
    }
  }

  // K-2
  const ignoreMatch = IGNORE_DEFAULT_ARGS_RE.exec(masked);
  if (ignoreMatch) {
    findings.push({
      rule: 'K-2',
      line: lineOf(source, ignoreMatch.index),
      message: 'ignoreDefaultArgs: true drops the library keychain defaults',
    });
  }

  // K-3
  if (rel !== SHARED_CONSTANT_FILE && !isTestFile(rel)) {
    for (const literal of literals) {
      if (KEYCHAIN_FLAG_RE.test(literal.content)) {
        findings.push({
          rule: 'K-3',
          line: lineOf(literalSource, literal.start),
          message: 'literal keychain flag; use the shared constant from @memda/shared/chrome-keychain-args',
        });
      }
    }
  }

  return findings;
}

function loadAllowlist(root) {
  const file = path.join(root, ALLOW_PATH);
  if (!fs.existsSync(file)) return [];
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`${ALLOW_PATH}: not valid JSON (${error.message})`);
  }
  if (!Array.isArray(parsed)) throw new Error(`${ALLOW_PATH}: must be a JSON array`);
  for (const entry of parsed) {
    if (!entry || !entry.file || !entry.rule) {
      throw new Error(`${ALLOW_PATH}: every entry needs "file" and "rule"`);
    }
    if (typeof entry.reason !== 'string' || !entry.reason.trim()) {
      throw new Error(`${ALLOW_PATH}: entry for ${entry.file} (${entry.rule}) has an empty reason`);
    }
  }
  return parsed;
}

function allowMatches(allow, rel, rule) {
  return allow.some((entry) => entry.file === rel && entry.rule === rule);
}

function scan(root, scanRoot) {
  const allow = loadAllowlist(root);
  const findings = [];
  let scanned = 0;
  for (const { rel, abs } of collectFiles(root, scanRoot)) {
    scanned += 1;
    const source = fs.readFileSync(abs, 'utf8');
    for (const finding of lintSource(rel, source)) {
      if (allowMatches(allow, rel, finding.rule)) continue;
      findings.push({ ...finding, file: rel });
    }
  }
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
  return { scanned, findings };
}

function main(argv) {
  const requestedRoot = option(argv, '--root');
  const scanRoot = requestedRoot ? path.resolve(requestedRoot) : null;
  const { scanned, findings } = scan(REPO_ROOT, scanRoot);
  if (findings.length) {
    process.stderr.write(`[chrome-keychain-lint] failed (${findings.length} finding(s), ${scanned} files scanned)\n`);
    for (const finding of findings) {
      process.stderr.write(`  ${finding.rule} ${finding.file}:${finding.line} ${finding.message}\n`);
    }
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`[chrome-keychain-lint] ok (${scanned} files scanned)\n`);
}

module.exports = { lintSource, scan, isTestFile, isExcluded, MARKER_SWITCHES };

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`[chrome-keychain-lint] ${error.message}\n`);
    process.exitCode = 1;
  }
}
