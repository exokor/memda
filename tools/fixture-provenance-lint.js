#!/usr/bin/env node
'use strict';

// fixture-provenance-lint: a generic, value-free guard over test GOLDEN and FIXTURE files.
//
// Why this exists: a pre-public audit found real session material saved as a test golden,
// a real terminal capture and a real pasted session checked in under `tests/**/golden/` and
// `tests/**/fixtures/`. Every pattern scan passed them, because the leaked material is
// natural-language prose, not a token or a path. This lint judges file NAMES, provenance WORDING
// and prose SHAPE only -- it carries no private term, name or owner text (the phrase list below is
// generic English), so open-source contributors run the same check at pre-commit.
//
// Scope: a file whose path carries a `golden/` or `fixtures/` segment at or below a `tests*/`
// directory (`tests/`, `tests-integration/`, `tests-e2e/`, `tests-slow/`, in any package).
//
// Usage:
//   node tools/fixture-provenance-lint.js [--staged | --tree [--rev <ref>] | <paths...>]
//                                         [--root <dir>] [--json]
//
//   --staged   judge only added/copied/renamed/modified STAGED files; content is read from the
//              index (`git show :path`), so a working-tree edit that is not staged is invisible.
//   --tree     judge every tracked file (`git ls-files`), or every file in `<rev>`
//              (`git ls-tree -r <rev>`, contents read with `git show <rev>:path`).
//   <paths...> judge exactly these repository-relative paths (in-scope ones only).
//   (no mode)  default is --tree.
//
// Exit codes: 0 clean, 1 findings (or an invalid allowlist entry), 2 could not judge (git error,
// unreadable file, bad usage). `allowlist-stale` is a WARNING and never changes the exit code.
//
// Rules (each finding is a row `<path> <rule> <detail>`; the matched TEXT is never printed -- a
// detail is a rule name, a line number, a path segment or a README path):
//   (a) provenance-name    a path segment at or below the golden/fixtures dir contains `owner-`,
//                          `real-` or `capture` (case-insensitive; directories count too).
//   (a) provenance-wording the file, a covering README*, or a comment in it contains a phrase from
//                          PROVENANCE_PHRASES / PROVENANCE_PATTERNS. A README hit flags the README
//                          and every in-scope file it covers.
//   (b) prose-cjk          a run of >= 12 CJK characters (Han / Hiragana / Katakana / Hangul).
//                          JSON string escapes are decoded first (parse + walk string values).
//   (b) prose-chat         a chat-like natural-language string value (JSON) or blank-line paragraph
//                          (other text): >= 280 chars, >= 70% letters/spaces/punctuation,
//                          >= 3 sentence terminators, >= 40 words, after ANSI / box-drawing strip.
//   allowlist-invalid      an allowlist entry with a missing or too-short `synthetic` statement.
//
// Exemptions:
//   * lint/fixture-provenance.allow.json exempts a path from ALL rules. Each entry is
//     `{ "path": "<exact | dir/ | glob>", "synthetic": "<one sentence of evidence>" }`.
//   * rule (b) only, an in-file marker exempts the file: a top-level JSON key `synthetic` /
//     `_synthetic`, or a first-5-lines line containing `synthetic`.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// ---------------------------------------------------------------------------------------------
// Configuration (the phrase list is deliberately small and documented here, and nowhere else).
// ---------------------------------------------------------------------------------------------

// Phrase families for rule (a) provenance-wording. Each is matched case-insensitively with runs of
// whitespace/hyphens between the words, so `real-capture`, `real capture` and `Real  Capture` all
// hit. The list is intentionally short: a phrase earns its place only when it names a provenance
// claim (that a fixture is a real/live/owner artifact) rather than ordinary prose.
const PROVENANCE_PHRASES = Object.freeze([
  { rule: 'real-capture', re: /real[\s-]+capture/i },
  { rule: 'live-session', re: /live[\s-]+session/i },
  { rule: 'owner-selected', re: /the[\s-]+owner[\s-]+selected/i },
  { rule: 'verbatim-from', re: /verbatim[\s-]+from/i },
  // `captured from` must be followed (within a short window) by live/real/production to count.
  { rule: 'captured-from-production', re: /captured[\s-]+from[\s\S]{0,24}?\b(?:live|real|production)\b/i },
]);

// Rule (b) prose-cjk: Han (incl. CJK Unified Ideographs), Hiragana, Katakana or Hangul, 12+ in a run.
const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{12,}/u;

// Rule (b) prose-chat thresholds (see the header for the meaning of each).
const CHAT_MIN_CHARS = 280;
const CHAT_MIN_LETTER_SPACE_PUNCT = 0.70;
const CHAT_MIN_TERMINATORS = 3;
const CHAT_MIN_WORDS = 40;
// A "prose word": starts with a letter, then letters / digits / apostrophe / hyphen, with an
// optional trailing sentence terminator. This is the discriminator that keeps CODE and TUI captures
// out: a JSON blob, a shell transcript or an identifier like `identity_id/maker` produces tokens
// that are not prose words, so their wordish ratio falls below CHAT_MIN_WORDISH.
const PROSE_WORD = /^[\p{L}][\p{L}\p{N}'’-]*[.,;:!?]?$/u;
const CHAT_MIN_WORDISH = 0.85;
// "Pure prose" condition: a chat-style block holds only letters, digits, whitespace and ordinary
// sentence punctuation. Anything else (brackets, `=`, `|`, backtick, `~`, `_`, `@`, `$`, `%`, `&`,
// `#`, `*`, `<`, `>`, `\`, `/`, TUI prompt glyphs like `❯`/`⏺`) is a CODE/TUI marker; a single one
// disqualifies the block. This is the tuning that keeps JSON blobs, shell transcripts and PTY
// captures out -- every current code-like or TUI-like fixture carries at least one such character.
const NON_PROSE_CHAR = /[^\p{L}\p{N}\s.,;:!?'"()\-–—…«»„“”‘’]/u;

// ANSI escapes (CSI + OSC + single-char) and box-drawing / block-element glyphs, stripped before the
// prose-chat test so a TUI capture does not look like a chat message.
const ANSI_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const BOX_RE = /[─-╿▀-▟]/g;

const LINT_NAME = 'fixture-provenance';
const ALLOWLIST_RELATIVE = path.join('lint', 'fixture-provenance.allow.json');
const MIN_SYNTHETIC = 20;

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
  // tree that carries no packages/shared, and the hook always passes --root, so the require is
  // never reached there. (A literal specifier, so the static require walk still follows it.)
  opts.root = path.resolve(opts.root || require('../packages/shared/repo-root.js').resolveRepoRoot(__dirname));
  return opts;
}

function setMode(current, next) {
  if (current && current !== next) throw new UsageError(`conflicting modes: --${current} and --${next}`);
  return next;
}

class UsageError extends Error {}

// ---------------------------------------------------------------------------------------------
// git plumbing
// ---------------------------------------------------------------------------------------------

function git(root, args, { buffer = false } = {}) {
  try {
    return execFileSync('git', ['-C', root, ...args], {
      encoding: buffer ? 'buffer' : 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const detail = (error.stderr || '').toString().trim().split('\n')[0] || error.message;
    throw new UnjudgeableError(`git ${args[0]} failed: ${detail}`);
  }
}

class UnjudgeableError extends Error {}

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

function indexContent(root, rel) {
  try {
    return git(root, ['show', `:${rel}`]);
  } catch {
    return null;
  }
}

function revContent(root, rev, rel) {
  try {
    return git(root, ['show', `${rev}:${rel}`]);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Scope
// ---------------------------------------------------------------------------------------------

/** `tests`, `tests-integration`, `tests-e2e`, `tests-slow`, ... -- a `tests` segment, optionally dashed. */
function isTestsSegment(segment) {
  return /^tests($|-)/.test(segment);
}

/** { rootIndex, rootDir, testsIndex } when `rel` sits under a tests-glob dir's golden/fixtures, else null. */
function scopeOf(rel) {
  const segments = rel.split('/');
  let testsIndex = -1;
  for (let i = 0; i < segments.length; i += 1) {
    if (isTestsSegment(segments[i])) { testsIndex = i; break; }
  }
  if (testsIndex < 0) return null;
  for (let i = testsIndex + 1; i < segments.length; i += 1) {
    if (segments[i] === 'golden' || segments[i] === 'fixtures') {
      return { rootIndex: i, rootDir: segments.slice(0, i + 1).join('/'), testsIndex };
    }
  }
  return null;
}

const NAME_RE = /owner-|real-|capture/i;

// ---------------------------------------------------------------------------------------------
// Content analysis
// ---------------------------------------------------------------------------------------------

function stripVisual(text) {
  return text.replace(ANSI_RE, '').replace(BOX_RE, '');
}

/** A natural-language chat-like block? See CHAT_* thresholds. */
function isChatProse(text) {
  if (text.length < CHAT_MIN_CHARS) return false;
  if (NON_PROSE_CHAR.test(text)) return false;
  let lettersSpacesPunct = 0;
  for (const ch of text) {
    if (/\p{L}|\s|\p{P}/u.test(ch)) lettersSpacesPunct += 1;
  }
  if (lettersSpacesPunct / text.length < CHAT_MIN_LETTER_SPACE_PUNCT) return false;
  const terminators = (text.match(/[.!?]/g) || []).length;
  if (terminators < CHAT_MIN_TERMINATORS) return false;
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  if (tokens.length < CHAT_MIN_WORDS) return false;
  const wordish = tokens.filter((token) => PROSE_WORD.test(token)).length;
  return wordish / tokens.length >= CHAT_MIN_WORDISH;
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Every string value in a parsed JSON document, in document order. */
function jsonStrings(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const item of value) jsonStrings(item, out);
  else if (value && typeof value === 'object') for (const key of Object.keys(value)) jsonStrings(value[key], out);
  return out;
}

/** Rule (b) exemption marker: a top-level `synthetic` key, or a `synthetic` line in the first 5 lines. */
function hasSyntheticMarker(rel, text, parsed) {
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    for (const key of Object.keys(parsed)) if (/synthetic/i.test(key)) return true;
  }
  return text.split('\n', 5).some((line) => /synthetic/i.test(line));
}

/** Analyse one file's content. Returns an array of { rule, detail } (rule (b) only when not exempt). */
function contentFindings(rel, text, exemptB) {
  const findings = [];
  const parsed = /\.json$/i.test(rel) ? parseJson(text) : undefined;

  // (a) provenance-wording on the file itself. Scan raw text so a comment or a string value is hit;
  // report the FIRST matching line and stop.
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    if (PROVENANCE_PHRASES.some((phrase) => phrase.re.test(lines[i]))) {
      findings.push({ rule: 'provenance-wording', detail: `content line ${i + 1}` });
      break;
    }
  }

  if (exemptB) return findings;

  // (b) prose-cjk -- decode JSON escapes first where we can.
  const cjkCandidates = parsed === undefined ? [text] : jsonStrings(parsed);
  if (cjkCandidates.some((value) => CJK_RUN.test(value))) {
    findings.push({ rule: 'prose-cjk', detail: parsed === undefined ? 'run' : 'json-string' });
  }

  // (b) prose-chat.
  if (parsed === undefined) {
    for (const para of paragraphs(text)) {
      if (isChatProse(stripVisual(para.text))) {
        findings.push({ rule: 'prose-chat', detail: `line ${para.line}` });
        break;
      }
    }
  } else {
    for (const value of jsonStrings(parsed)) {
      if (isChatProse(stripVisual(value))) {
        findings.push({ rule: 'prose-chat', detail: 'json-string' });
        break;
      }
    }
  }
  return findings;
}

/** Blank-line-separated paragraphs with their 1-based start line. */
function paragraphs(text) {
  const out = [];
  let start = 1;
  let buffer = [];
  const flush = (line) => {
    if (buffer.join('\n').trim()) out.push({ text: buffer.join('\n'), line: start });
    buffer = [];
    start = line + 1;
  };
  text.split('\n').forEach((line, index) => {
    if (line.trim() === '') flush(index + 1);
    else buffer.push(line);
  });
  flush(text.split('\n').length + 1);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Allowlist
// ---------------------------------------------------------------------------------------------

function loadAllowlist(root) {
  const file = path.join(root, ALLOWLIST_RELATIVE);
  if (!fs.existsSync(file)) return { entries: [], file };
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new UnjudgeableError(`could not read ${ALLOWLIST_RELATIVE}: ${error.message}`);
  }
  const entries = Array.isArray(raw.entries) ? raw.entries : [];
  return { entries, file };
}

function globToRe(glob) {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

function allowlistMatcher(entry) {
  const target = String(entry.path || '');
  if (target.endsWith('/')) {
    const prefix = target.replace(/\/+$/, '');
    return (rel) => rel === prefix || rel.startsWith(`${prefix}/`);
  }
  if (target.includes('*') || target.includes('?')) {
    const re = globToRe(target);
    return (rel) => re.test(rel);
  }
  return (rel) => rel === target;
}

// ---------------------------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------------------------

function collectFiles(root, opts) {
  if (opts.mode === 'staged') return { files: stagedPaths(root), read: (rel) => indexContent(root, rel) };
  if (opts.mode === 'paths') return { files: opts.paths.slice(), read: (rel) => readDisk(root, rel) };
  const files = treePaths(root, opts.rev);
  const read = opts.rev ? (rel) => revContent(root, opts.rev, rel) : (rel) => readDisk(root, rel);
  return { files, read };
}

/** The tracked file names directly inside `dir` (index for --staged/--paths, the rev for --rev). */
function trackedInDir(root, opts, dir) {
  const out = opts.mode === 'tree' && opts.rev
    ? git(root, ['ls-tree', '--name-only', '-z', opts.rev, '--', dir])
    : git(root, ['ls-files', '-z', '--', dir]);
  return out.split('\0').filter(Boolean).map((entry) => entry.slice(entry.lastIndexOf('/') + 1));
}

function readDisk(root, rel) {
  try {
    return fs.readFileSync(path.join(root, rel), 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw new UnjudgeableError(`could not read ${rel}: ${error.message}`);
  }
}

/** Ancestor directories of `rel` from its own directory up to and including the scope root. */
function ancestorDirs(rel, rootIndex) {
  const segments = rel.split('/');
  const dirs = [];
  for (let i = segments.length - 1; i >= rootIndex + 1; i -= 1) dirs.push(segments.slice(0, i).join('/'));
  return dirs;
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

  let listing;
  let allow;
  try {
    listing = collectFiles(opts.root, opts);
    allow = loadAllowlist(opts.root);
  } catch (error) {
    process.stderr.write(`[${LINT_NAME}] could not judge: ${error.message}\n`);
    return 2;
  }

  const inScope = listing.files.filter((rel) => scopeOf(rel) !== null);
  const findings = [];
  const warnings = [];

  const contentCache = new Map();
  const readCached = (rel) => {
    if (!contentCache.has(rel)) contentCache.set(rel, listing.read(rel));
    return contentCache.get(rel);
  };

  // allowlist-invalid: an entry whose `synthetic` statement is missing or too short is an error.
  const matchers = [];
  for (const entry of allow.entries) {
    const statement = typeof entry.synthetic === 'string' ? entry.synthetic.trim() : '';
    if (statement.length < MIN_SYNTHETIC) {
      findings.push({ path: String(entry.path || ''), rule: 'allowlist-invalid', detail: 'synthetic statement missing or < 20 chars' });
      continue;
    }
    matchers.push({ entry, match: allowlistMatcher(entry), hits: 0 });
  }

  // README detection per directory (cached). One `git ls-files` / `ls-tree` per unique directory, so
  // a covering README already in the index still flags a staged fixture even when the README itself
  // is not part of this change.
  const dirReadmes = new Map();
  const readmesInDir = (dir) => {
    if (!dirReadmes.has(dir)) {
      const names = trackedInDir(opts.root, opts, dir).filter((name) => /^README/i.test(name));
      dirReadmes.set(dir, names.map((name) => `${dir}/${name}`));
    }
    return dirReadmes.get(dir);
  };

  const readmePhraseCache = new Map();
  const readmeHit = (readmeRel) => {
    if (readmePhraseCache.has(readmeRel)) return readmePhraseCache.get(readmeRel);
    const text = readCached(readmeRel);
    let hit = null;
    if (typeof text === 'string') {
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        if (PROVENANCE_PHRASES.some((phrase) => phrase.re.test(lines[i]))) { hit = { line: i + 1 }; break; }
      }
    }
    readmePhraseCache.set(readmeRel, hit);
    return hit;
  };

  for (const rel of inScope) {
    const scope = scopeOf(rel);
    const text = listing.read(rel);
    if (text === null) throw new UnjudgeableError(`could not read ${rel}`);

    const permitted = matchers.find((m) => m.match(rel));
    if (permitted) { permitted.hits += 1; continue; }

    const parsed = /\.json$/i.test(rel) ? parseJson(text) : undefined;
    const exemptB = hasSyntheticMarker(rel, text, parsed);

    // (a) provenance-name -- any segment at or below the golden/fixtures dir.
    const segments = rel.split('/');
    for (let i = scope.rootIndex; i < segments.length; i += 1) {
      if (NAME_RE.test(segments[i])) {
        findings.push({ path: rel, rule: 'provenance-name', detail: `segment ${segments[i]}` });
        break;
      }
    }

    for (const finding of contentFindings(rel, text, exemptB)) {
      findings.push({ path: rel, rule: finding.rule, detail: finding.detail });
    }

    // (a) provenance-wording via a covering README* (its directory or any parent up to the scope root).
    let coveredBy = null;
    for (const dir of ancestorDirs(rel, scope.rootIndex)) {
      const match = readmesInDir(dir).map((readmeRel) => ({ readmeRel, hit: readmeHit(readmeRel) })).find((x) => x.hit);
      if (match) {
        if (!findings.some((f) => f.path === match.readmeRel && f.rule === 'provenance-wording')) {
          findings.push({ path: match.readmeRel, rule: 'provenance-wording', detail: `readme line ${match.hit.line}` });
        }
        coveredBy = match.readmeRel;
        break;
      }
    }
    if (coveredBy) findings.push({ path: rel, rule: 'provenance-wording', detail: `covered by ${coveredBy}` });
  }

  // Stale allowlist entries: they matched no in-scope file (a warning, never an error). Only a whole
  // `--tree` run can prove an entry is stale -- `--staged` and `<paths...>` judge a subset, where an
  // entry simply matched nothing THIS run, and warning about it would nag every commit.
  if (opts.mode === 'tree') {
    for (const m of matchers) {
      if (m.hits === 0) warnings.push({ path: String(m.entry.path || ''), rule: 'allowlist-stale', detail: 'matches no in-scope file' });
    }
  }

  findings.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.rule < b.rule ? -1 : 1));
  const byRule = {};
  for (const f of findings) byRule[f.rule] = (byRule[f.rule] || 0) + 1;
  const verdict = findings.length ? 'findings' : 'clean';

  for (const f of findings) process.stdout.write(`${f.path} ${f.rule} ${f.detail}\n`);
  for (const w of warnings) process.stdout.write(`warning: ${w.path} ${w.rule} ${w.detail}\n`);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ verdict, findings, warnings, counts: { files: inScope.length, findings: findings.length, warnings: warnings.length, byRule } })}\n`);
  } else if (!findings.length && !warnings.length) {
    process.stdout.write(`[${LINT_NAME}] clean: ${inScope.length} file(s)\n`);
  } else if (!findings.length) {
    process.stdout.write(`[${LINT_NAME}] clean: ${inScope.length} file(s), ${warnings.length} stale allowlist warning(s)\n`);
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

module.exports = { scopeOf, isChatProse, stripVisual, CJK_RUN, PROVENANCE_PHRASES, paragraphs };
