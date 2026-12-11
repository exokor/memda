#!/usr/bin/env node
'use strict';

// doc-file-lint: a generic, dependency-free guard that refuses design docs, design notes, evidence
// captures and other private-doc-shaped files in this public source tree.
//
// Why this exists: the open-source docs live in this repository; design docs, investigation notes
// and evidence files belong elsewhere. Design docs previously kept landing in `docs/` because no
// always-on check refused them. This check is always runnable: it judges a file's
// PATH (its extension, and whether it sits under a `docs/` or `evidence/` directory) against a
// small built-in allow set plus `lint/doc-files.allow.json`, so any contributor runs the same check
// at pre-commit and CI, with no private data.
//
// Scope: every tracked/staged path. A path is JUDGED when it is doc-like -- its extension is one of
// DOC_EXTENSIONS, or any path segment is `docs` or `evidence`. A judged path is REFUSED unless it is
// allowed (see "Allowed" below).
//
// Usage (same CLI shape as tools/media-file-lint.js):
//   node tools/doc-file-lint.js [--staged | --tree [--rev <ref>] | <paths...>]
//                               [--root <dir>] [--json]
//
//   --staged   judge only added/copied/renamed/modified STAGED paths (`git diff --cached`), honouring
//              GIT_INDEX_FILE, so a working-tree edit that is not staged is invisible.
//   --tree     judge every tracked path (`git ls-files`), or every path in `<rev>` (`git ls-tree -r`).
//   <paths...> judge exactly these repository-relative paths.
//   (no mode)  default is --tree.
//
// Exit codes: 0 clean, 1 findings (a refused path or an invalid allowlist entry), 2 could not judge
// (git error, bad usage, or a malformed allowlist file).
//
// Allowed (a judged path that matches none of these is refused):
//   1. The published open-source docs: `docs/site/**`, `docs/contributing/**`, `docs/README.md`, and
//      the top-level `README.md`, `ARCHITECTURE.md`, `FEATURES.md`, `FEATURES.*.md`,
//      `THIRD_PARTY_NOTICES.md`, `CHANGELOG.md`, `CONTRIBUTING.md`, `SECURITY.md`,
//      `CODE_OF_CONDUCT.md`, `LICENSE*`, `NOTICE*`.
//   2. Agent instruction files read at run time: any `CLAUDE.md` and `AGENTS.md`.
//   3. Package READMEs: `packages/<pkg>/README.md` and `packages/<pkg>/<dir>/README.md` (one level).
//   4. Runtime assets and test fixtures listed by glob in `lint/doc-files.allow.json` (each entry
//      `{ "glob": ..., "reason": ... }`).
//
// Always refused regardless of the allow list (a private-doc shape that must never land here):
//   * a date-stamped file under `docs/` (`docs/*-YYYY-MM-DD.*`) or a date-stamped HTML file anywhere
//     (`*-20NN-NN-NN.html`), outside test fixtures;
//   * `docs/INDEX.html`;
//   * `docs/evidence/**`;
//   * `*-evidence.md` outside test fixtures.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// ---------------------------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------------------------

const LINT_NAME = 'doc-file';
// The one-line refusal row prefix, exactly as the CLAUDE.md "Design docs" note names it.
const ROW_PREFIX = 'doc-file-lint';
const ALLOWLIST_RELATIVE = path.join('lint', 'doc-files.allow.json');
const MIN_REASON = 15;

// Doc-like extensions, matched case-insensitively on the final path segment.
const DOC_EXTENSIONS = Object.freeze(new Set([
  'md', 'mdx', 'markdown', 'html', 'htm', 'rst', 'adoc', 'pdf', 'txt', 'docx',
]));
const HTML_EXTENSIONS = Object.freeze(new Set(['html', 'htm']));

// Top-level files that are published open-source docs (rule 1).
const TOP_LEVEL_ALLOWED = Object.freeze(new Set([
  'README.md', 'ARCHITECTURE.md', 'FEATURES.md', 'THIRD_PARTY_NOTICES.md',
  'CHANGELOG.md', 'CONTRIBUTING.md', 'SECURITY.md', 'CODE_OF_CONDUCT.md',
]));

// A private-doc date stamp: `<stem>-YYYY-MM-DD.<ext>` on the final path segment.
const DATE_STAMP_RE = /-\d{4}-\d{2}-\d{2}\.[^./]+$/;

// The one-line refusal printed for each refused path. It names no private path.
const REFUSAL_REASON =
  'design docs, notes and evidence are not kept in this repository; write them in the maintainers\' '
  + 'private docs repository (see CLAUDE.md "Design docs")';

// ---------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = { mode: null, rev: null, root: null, json: false, paths: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--staged') opts.mode = setMode(opts.mode, 'staged');
    else if (arg === '--tree') opts.mode = setMode(opts.mode, 'tree');
    else if (arg === '--rev') { opts.rev = argv[i += 1]; opts.mode = setMode(opts.mode, 'tree'); }
    else if (arg === '--root') opts.root = argv[i += 1];
    else if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg.startsWith('--')) throw new UsageError(`unknown argument ${arg}`);
    else opts.paths.push(arg);
  }
  if (opts.rev !== null && opts.rev === undefined) throw new UsageError('--rev needs a value');
  if (opts.root !== null && opts.root === undefined) throw new UsageError('--root needs a value');
  if (!opts.mode) opts.mode = opts.paths.length ? 'paths' : 'tree';
  // The repo-root resolver is loaded lazily: a hook fixture copies this one file into a throwaway
  // tree that carries no packages/shared, and the hook always passes --root, so the require is never
  // reached there. (A literal specifier, so the static require walk still follows it.)
  opts.root = path.resolve(opts.root || require('../packages/shared/repo-root.js').resolveRepoRoot(__dirname));
  return opts;
}

function setMode(current, next) {
  if (current && current !== next) throw new UsageError(`conflicting modes: --${current} and --${next}`);
  return next;
}

class UsageError extends Error {}
class UnjudgeableError extends Error {}

// ---------------------------------------------------------------------------------------------
// git plumbing (all listing is path-only -- this lint never reads file bytes)
// ---------------------------------------------------------------------------------------------

function git(root, args) {
  try {
    return execFileSync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const detail = (error.stderr || '').toString().trim().split('\n')[0] || error.message;
    throw new UnjudgeableError(`git ${args[0]} failed: ${detail}`);
  }
}

/** Staged paths with status A/C/R/M, repo-relative (destination path for renames/copies). */
function stagedPaths(root) {
  const out = git(root, ['diff', '--cached', '--name-status', '-z', '--diff-filter=ACMR', '-M', '-C']);
  const tokens = out.split('\0');
  const files = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const status = tokens[i];
    if (!status) continue;
    const kind = status[0];
    if (kind === 'R' || kind === 'C') { i += 2; files.push(tokens[i]); } // old, new -> take new
    else { i += 1; files.push(tokens[i]); }
  }
  return files.filter(Boolean);
}

function treePaths(root, rev) {
  const out = rev
    ? git(root, ['ls-tree', '-r', '--name-only', '-z', rev])
    : git(root, ['ls-files', '-z']);
  return out.split('\0').filter(Boolean);
}

// ---------------------------------------------------------------------------------------------
// The rule
// ---------------------------------------------------------------------------------------------

function extOf(rel) {
  const base = rel.slice(rel.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot < 0 ? '' : base.slice(dot + 1).toLowerCase();
}

/** A path is JUDGED when it is doc-like: a doc extension, or any `docs`/`evidence` segment. */
function isDocLike(rel) {
  const segments = rel.split('/');
  if (DOC_EXTENSIONS.has(extOf(rel))) return true;
  return segments.includes('docs') || segments.includes('evidence');
}

/** `tests`, `tests-integration`, `tests-e2e`, `tests-slow`, `fixtures`, `golden`, `__fixtures__`. */
function isTestFixturePath(rel) {
  return rel.split('/').some((segment) => (
    /^tests($|-)/.test(segment)
    || segment === 'fixtures' || segment === 'golden' || segment === '__fixtures__'
  ));
}

/** A private-doc shape that no allow entry may exempt (outside test fixtures for the date/evidence forms). */
function alwaysRefused(rel) {
  const segments = rel.split('/');
  const base = segments[segments.length - 1];
  const underDocs = segments.includes('docs');
  const fixture = isTestFixturePath(rel);

  if (rel === 'docs/INDEX.html') return true;
  if (underDocs && segments[segments.indexOf('docs') + 1] === 'evidence') return true;

  if (!fixture && DATE_STAMP_RE.test(base)) {
    if (underDocs) return true; // docs/*-YYYY-MM-DD.*
    if (HTML_EXTENSIONS.has(extOf(rel))) return true; // *-20NN-NN-NN.html anywhere
  }

  if (!fixture && /-evidence\.md$/i.test(base)) return true;
  return false;
}

/** Rules 1-3: the built-in allow set, independent of lint/doc-files.allow.json. */
function isBuiltinAllowed(rel) {
  const segments = rel.split('/');
  const base = segments[segments.length - 1];

  // Rule 1 -- the published open-source docs.
  if (rel === 'docs/README.md') return true;
  if (rel.startsWith('docs/site/') || rel.startsWith('docs/contributing/')) return true;
  if (segments.length === 1) {
    if (TOP_LEVEL_ALLOWED.has(rel)) return true;
    if (/^FEATURES\..*\.md$/i.test(rel)) return true;
    if (/^LICENSE/i.test(rel)) return true;
    if (/^NOTICE/i.test(rel)) return true;
  }

  // Rule 2 -- agent instruction files read at run time.
  if (base === 'CLAUDE.md' || base === 'AGENTS.md') return true;

  // Rule 3 -- package READMEs: packages/<pkg>/README.md and packages/<pkg>/<dir>/README.md.
  if (segments[0] === 'packages' && base === 'README.md'
      && (segments.length === 3 || segments.length === 4)) return true;

  return false;
}

// ---------------------------------------------------------------------------------------------
// Allowlist
// ---------------------------------------------------------------------------------------------

/** Load and validate lint/doc-files.allow.json. Any malformed shape is a could-not-judge error. */
function loadAllowlist(root) {
  const file = path.join(root, ALLOWLIST_RELATIVE);
  if (!fs.existsSync(file)) return { entries: [], file };
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new UnjudgeableError(`could not read ${ALLOWLIST_RELATIVE}: ${error.message}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.globs)) {
    throw new UnjudgeableError(`${ALLOWLIST_RELATIVE} must be an object with a "globs" array`);
  }
  const entries = raw.globs.map((entry, index) => {
    const where = `${ALLOWLIST_RELATIVE} globs[${index}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new UnjudgeableError(`${where} must be an object`);
    if (typeof entry.glob !== 'string' || entry.glob.length === 0) throw new UnjudgeableError(`${where} needs a "glob"`);
    if (typeof entry.reason !== 'string' || entry.reason.trim().length < MIN_REASON) {
      throw new UnjudgeableError(`${where} needs a "reason" of at least ${MIN_REASON} characters`);
    }
    return { glob: entry.glob, reason: entry.reason.trim() };
  });
  return { entries, file };
}

function globToRe(glob) {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

// ---------------------------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------------------------

function collectFiles(root, opts) {
  if (opts.mode === 'staged') return stagedPaths(root);
  if (opts.mode === 'paths') return opts.paths.slice();
  return treePaths(root, opts.rev);
}

function run() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`[${LINT_NAME}] ${error.message}\n`);
    process.stderr.write(`usage: node tools/${LINT_NAME}-lint.js [--staged | --tree [--rev <ref>] | <paths...>] [--root <dir>] [--json]\n`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write(`usage: node tools/${LINT_NAME}-lint.js [--staged | --tree [--rev <ref>] | <paths...>] [--root <dir>] [--json]\n`);
    return 0;
  }

  let files;
  let allow;
  try {
    files = collectFiles(opts.root, opts);
    allow = loadAllowlist(opts.root);
  } catch (error) {
    process.stderr.write(`[${LINT_NAME}] could not judge: ${error.message}\n`);
    return 2;
  }

  const allowRes = allow.entries.map((entry) => ({ glob: entry.glob, re: globToRe(entry.glob) }));
  const judged = files.filter(isDocLike);

  const findings = [];
  for (const rel of judged) {
    if (alwaysRefused(rel)) { findings.push({ path: rel, rule: 'doc-file-forbidden' }); continue; }
    if (isBuiltinAllowed(rel)) continue;
    if (allowRes.some((entry) => entry.re.test(rel))) continue;
    findings.push({ path: rel, rule: 'doc-file' });
  }

  findings.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.rule < b.rule ? -1 : 1));
  const byRule = {};
  for (const f of findings) byRule[f.rule] = (byRule[f.rule] || 0) + 1;
  const verdict = findings.length ? 'findings' : 'clean';

  for (const f of findings) process.stdout.write(`${ROW_PREFIX}: ${f.path}: ${REFUSAL_REASON}\n`);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ verdict, findings, counts: { files: judged.length, findings: findings.length, byRule } })}\n`);
  } else if (!findings.length) {
    process.stdout.write(`[${LINT_NAME}] clean: ${judged.length} file(s)\n`);
  }

  return findings.length ? 1 : 0;
}

if (require.main === module) {
  try {
    process.exitCode = run();
  } catch (error) {
    process.stderr.write(`[${LINT_NAME}] could not judge: ${error instanceof Error ? error.message : error}\n`);
    process.exitCode = 2;
  }
}

module.exports = {
  isDocLike, isTestFixturePath, alwaysRefused, isBuiltinAllowed, globToRe, loadAllowlist,
  parseArgs, extOf, DOC_EXTENSIONS, REFUSAL_REASON, run,
};
