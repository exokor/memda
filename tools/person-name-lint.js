#!/usr/bin/env node
'use strict';

// person-name-lint: a generic, dependency-free guard that flags a "First Last" person-name
// SHAPE in test GOLDEN / FIXTURE files and in test-file string literals and comments.
//
// Why this exists: an owner ruling is that no person's name may sit in this open-source repo.
// A private, hashed name list catches KNOWN names at publish time, but that list lives outside
// this repository and a contributor cannot depend on it. This lint is the opposite kind of
// check: it carries only generic, public data (common given names and surnames) and fires on the
// SHAPE of a capitalised two-word pair, so any contributor runs the same check at pre-commit.
//
// It NEVER prints the matched name -- a finding is `<path>:<line> person-name col <n>`, so a
// contributor opens the file and CI logs stay free of names.
//
// Scope (an in-scope path is judged; anything else is ignored):
//   * a file under a `golden/` or `fixtures/` segment at or below a `tests*/` directory;
//   * a file under a `__fixtures__/` directory;
//   * a test file (`*.test.js`, `*.spec.js`, ... -- see TEST_FILE_RE).
//
// How a file is judged:
//   * a JS/TS file (see CODE_EXTS) -- only string literals, template literals and comments,
//     via a small tokenizer (no parser, no dependencies);
//   * any other in-scope file -- all of its text, after ANSI escape sequences are blanked out.
//
// Usage:
//   node tools/person-name-lint.js [--staged | --tree [--rev <ref>] | <paths...>]
//                                  [--root <dir>] [--json]
//
//   --staged   judge only added/copied/renamed/modified STAGED files; content is read from the
//              index (`git show :path`), so a working-tree edit that is not staged is invisible.
//              `GIT_INDEX_FILE` is honoured, because git is asked for the index, not the worktree.
//   --tree     judge every tracked file (`git ls-files`), or every file in `<rev>`
//              (`git ls-tree -r <rev>`, contents read with `git show <rev>:path`).
//   <paths...> judge exactly these repository-relative paths (in-scope ones only).
//   (no mode)  default is --tree.
//
// Exit codes: 0 clean, 1 findings (or an invalid allowlist entry), 2 could not judge (git error,
// unreadable file, bad usage, or a malformed allowlist file).
//
// Rule `person-name`: two adjacent capitalised words (`\p{Lu}\p{Ll}+`, so a leading capital and at
// least one lower-case letter), with an optional middle initial (`J.`), where the FIRST word is a
// known given name OR the SECOND word is a known surname. An `first.last@` e-mail-style handle
// whose parts hit the lists is the `handle` variant of the same rule.
//
// Precision (a word that is both a name and an ordinary word in this codebase):
//   * STOP_WORDS holds those words (`Will`, `Mark`, `Grant`, `Page`, `Read`, `Claude`, ...). A pair
//     with a stop word on one side fires only when the OTHER side hits its own list; a pair of two
//     stop words never fires (`Will Update` passes).
//   * SYNTHETIC_MARKERS holds the codebase's placeholder vocabulary (`Example`, `Placeholder`,
//     `Person`, `Test`, ...). A pair with a marker on EITHER side never fires (`Jordan Example`,
//     `Pat Person`).
//   * The two words of a pair are at most four spaces apart (a real name is one-space separated; a
//     wider gap is a column-aligned table, not a name).
//   * A pair inside a CamelCase identifier (no separating space) is not a pair.
//   * Pairs inside a URL and code-fence language tags are blanked before scanning.
//   * lint/person-name.allow.json lists `placeholders` (synthetic names that never fire) and
//     `paths` (exempt files, each with a reason of >= 20 characters).

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const LINT_NAME = 'person-name';
const ALLOWLIST_RELATIVE = path.join('lint', 'person-name.allow.json');
const NAMES_DIR = path.join(__dirname, 'person-name-lint');
const GIVEN_NAMES_FILE = path.join(NAMES_DIR, 'given-names.txt');
const SURNAMES_FILE = path.join(NAMES_DIR, 'surnames.txt');
const MIN_REASON = 20;

// A capitalised word: a leading capital letter, then one or more lower-case letters or combining
// marks. Requiring at least one trailing lower-case letter keeps single initials (`J`) and
// all-caps tokens (`API`) out.
const WORD = '\\p{Lu}[\\p{Ll}\\p{M}]+';
// "Adjacent" is up to four spaces/tabs between the words: a real name is one-space separated, and
// a wider gap is almost always a column-aligned table (two unrelated words lined up), not a name.
const PAIR_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_])(${WORD})(?:[ \\t]{1,4}\\p{Lu}\\.)?[ \\t]{1,4}(${WORD})(?![\\p{L}\\p{N}_])`,
  'gu',
);
const HANDLE_RE = /(?<![\p{L}\p{N}._'’‐-])([A-Za-z][A-Za-z0-9_'’-]*)\.([A-Za-z][A-Za-z0-9_'’-]*)@/gu;

// A URL (scheme://... or www....), blanked to spaces of the same length so offsets do not move.
const URL_RE = /\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S+/giu;
// A fenced-code language tag: keep the fence, blank the tag.
const FENCE_TAG_RE = /(^|\n)([ \t]*)(`{3,}|~{3,})[ \t]*([A-Za-z0-9+#._-]+)/g;
// ANSI escape sequences (CSI + OSC + single-char), blanked to spaces so offsets do not move.
const ANSI_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

// File kinds.
const CODE_EXTS = new Set(['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts']);
const DATA_EXTS = new Set([
  'json', 'jsonl', 'ndjson', 'txt', 'text', 'md', 'markdown', 'mdx', 'ansi', 'html', 'htm',
  'xml', 'yaml', 'yml', 'csv', 'tsv', 'snap', 'log', 'ini', 'cfg', 'conf', 'toml', 'sql', 'rst',
  'out', 'dat', 'golden', 'diff', 'patch', 'properties', 'env', 'sh', 'bash', 'zsh',
]);
const TEST_FILE_RE = /\.(?:test|spec)\.(?:[cm]?jsx?|tsx?)$/i;

// A `/\p{Lu}.../` regex literal may follow only one of these significant characters (or the start
// of the file); this is the usual heuristic that keeps `/` as division out of the tokenizer.
const REGEX_PRECEDER = new Set(['', '(', '[', '{', ',', ';', ':', '=', '!', '&', '|', '?', '+',
  '-', '*', '%', '<', '>', '~', '^']);

// ---------------------------------------------------------------------------------------------
// CLI (same shape as tools/fixture-provenance-lint.js)
// ---------------------------------------------------------------------------------------------

class UsageError extends Error {}
class UnjudgeableError extends Error {}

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
  // Lazily loaded so a caller that copies this one file into a throwaway tree (a hook fixture)
  // still works when it passes --root. The require is a literal so the static walk still sees it.
  opts.root = path.resolve(opts.root || require('../packages/shared/repo-root.js').resolveRepoRoot(__dirname));
  return opts;
}

function setMode(current, next) {
  if (current && current !== next) throw new UsageError(`conflicting modes: --${current} and --${next}`);
  return next;
}

// ---------------------------------------------------------------------------------------------
// git plumbing (mirrors tools/fixture-provenance-lint.js)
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

function contentAt(root, spec) {
  try {
    return git(root, ['show', spec]);
  } catch {
    return null;
  }
}

function readDisk(root, rel) {
  try {
    return fs.readFileSync(path.join(root, rel), 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw new UnjudgeableError(`could not read ${rel}: ${error.message}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Scope
// ---------------------------------------------------------------------------------------------

/** `tests`, `tests-integration`, `tests-e2e`, ... -- a `tests` segment, optionally dashed. */
function isTestsSegment(segment) {
  return /^tests($|-)/.test(segment);
}

function extOf(rel) {
  const base = rel.slice(rel.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot < 0 ? '' : base.slice(dot + 1).toLowerCase();
}

/** { mode: 'js' | 'text' } for an in-scope path, else null. */
function scopeOf(rel) {
  const segments = rel.split('/');
  const base = segments[segments.length - 1];
  const ext = extOf(rel);

  if (TEST_FILE_RE.test(base)) return { mode: 'js' };

  let inFixturesDir = false;
  if (segments.includes('__fixtures__')) {
    inFixturesDir = true;
  } else {
    let testsIndex = -1;
    for (let i = 0; i < segments.length; i += 1) {
      if (isTestsSegment(segments[i])) { testsIndex = i; break; }
    }
    if (testsIndex >= 0) {
      for (let i = testsIndex + 1; i < segments.length; i += 1) {
        if (segments[i] === 'golden' || segments[i] === 'fixtures') { inFixturesDir = true; break; }
      }
    }
  }
  if (!inFixturesDir) return null;
  if (CODE_EXTS.has(ext)) return { mode: 'js' };
  if (DATA_EXTS.has(ext)) return { mode: 'text' };
  return null;
}

// ---------------------------------------------------------------------------------------------
// Name data
// ---------------------------------------------------------------------------------------------

function loadWords(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new UnjudgeableError(`could not read ${path.relative(__dirname, file)}: ${error.message}`);
  }
  const set = new Set();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    set.add(line.toLowerCase());
  }
  return set;
}

// A stop word is a capitalised word that is also a person name but appears as an ordinary word in
// this codebase. The brief seeds the list; measurement against the repo tuned it (see the header).
// A stop word on one side of a pair fires only when the OTHER side hits its own list, so adding a
// word here weakens recall only for "<stop word> <non-surname>" / "<non-given-name> <stop word>".
const STOP_WORDS = new Set([
  // The brief's seeds.
  'will', 'mark', 'grant', 'chase', 'page', 'read', 'long', 'young', 'king', 'bill', 'may',
  'june', 'rose', 'hope',
  // This repo's own product, model and tool words that collide with the name lists.
  'claude', 'anthropic', 'dev', 'max', 'sonnet', 'opus', 'haiku', 'ultra', 'agent', 'code',
  'desktop', 'tunnel', 'tunnels', 'fable', 'tag', 'docs', 'sync', 'override', 'preview',
  'enterprise', 'current', 'member', 'work', 'house', 'beach', 'box', 'ink', 'direct', 'api',
  'sdk', 'docs',
  // Ordinary English / code words that collide with the name lists.
  'test', 'tests', 'sample', 'example', 'placeholder', 'name', 'type', 'date', 'time', 'state',
  'county', 'city', 'town', 'north', 'south', 'east', 'west', 'hill', 'hall', 'wood', 'stone',
  'green', 'field', 'lane', 'cook', 'baker', 'price', 'day', 'week', 'month', 'spring', 'summer',
  'winter', 'fall', 'march', 'april', 'august', 'frost', 'miles', 'jones', 'brown', 'white',
  'black', 'gray', 'grey', 'golden', 'main', 'park', 'river', 'forest', 'lake', 'port', 'cross',
  'case', 'change', 'course', 'force', 'frame', 'game', 'group', 'handle', 'head', 'line', 'list',
  'mode', 'node', 'order', 'pack', 'pool', 'post', 'root', 'rule', 'server', 'set', 'shell',
  'shift', 'site', 'source', 'split', 'stack', 'stream', 'string', 'system', 'task', 'team',
  'unit', 'user', 'value', 'view', 'world', 'zoe', 'dean', 'chip', 'drew', 'art', 'eve',
  'ray', 'reed', 'wade', 'earl', 'ward', 'key', 'penny', 'dolly', 'marina', 'lan', 'mia', 'lu',
  'power', 'jordan', 'branch', 'york', 'nam', 'monte',
]);

// Synthetic-marker words: the codebase's own placeholder vocabulary. A pair with one of these on
// EITHER side never fires -- these are the "<Given> Example" / "<X> Person" shapes a fixture uses
// on purpose, not a person's name. (A stop word, by contrast, only demands that the other side hit
// its own list; a synthetic marker suppresses the pair outright.)
const SYNTHETIC_MARKERS = new Set([
  'example', 'placeholder', 'sample', 'test', 'tests', 'demo', 'dummy', 'foo', 'bar', 'baz', 'qux',
  'person', 'user', 'owner', 'account', 'name', 'widget', 'thing', 'item', 'entry', 'record',
  'entity', 'alias', 'fixture', 'synthetic',
]);

// ---------------------------------------------------------------------------------------------
// Text transforms (all length-preserving, so offsets map back to the source)
// ---------------------------------------------------------------------------------------------

function blankMatches(text, re) {
  return text.replace(re, (m) => ' '.repeat(m.length));
}

function transformText(text) {
  let out = blankMatches(text, ANSI_RE);
  out = blankMatches(out, URL_RE);
  out = out.replace(FENCE_TAG_RE, (m, lead, indent, fence, tag) => lead + indent + fence + ' '.repeat(tag.length));
  return out;
}

function lineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) if (text[i] === '\n') starts.push(i + 1);
  return starts;
}

function posFromOffset(starts, offset) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid; else hi = mid - 1;
  }
  return { line: lo + 1, col: offset - starts[lo] + 1 };
}

// ---------------------------------------------------------------------------------------------
// The rule
// ---------------------------------------------------------------------------------------------

/** Does the pair (w1, w2) fire? Stop words need the other side to hit its own list. */
function pairFires(given, surnames, w1, w2) {
  const l1 = w1.toLowerCase();
  const l2 = w2.toLowerCase();
  if (SYNTHETIC_MARKERS.has(l1) || SYNTHETIC_MARKERS.has(l2)) return false;
  const a = given.has(l1);
  const b = surnames.has(l2);
  const s1 = STOP_WORDS.has(l1);
  const s2 = STOP_WORDS.has(l2);
  if (s1 && s2) return false;
  if (s1) return b;
  if (s2) return a;
  return a || b;
}

function placeholderKey(a, b) {
  return `${a} ${b}`.toLowerCase().replace(/\s+/g, ' ').trim();
}

/** Scan one already-transformed buffer (same length as the source slice it came from). */
function scanBuffer(buf, baseOffset, starts, ctx) {
  const hits = [];
  for (const m of buf.matchAll(PAIR_RE)) {
    const w1 = m[1];
    const w2 = m[2];
    if (ctx.placeholders.has(placeholderKey(w1, w2))) continue;
    if (!pairFires(ctx.given, ctx.surnames, w1, w2)) continue;
    const pos = posFromOffset(starts, baseOffset + m.index);
    hits.push(pos);
  }
  for (const m of buf.matchAll(HANDLE_RE)) {
    const p1 = m[1];
    const p2 = m[2];
    if (ctx.placeholders.has(placeholderKey(p1, p2))) continue;
    if (!pairFires(ctx.given, ctx.surnames, p1, p2)) continue;
    const pos = posFromOffset(starts, baseOffset + m.index);
    hits.push(pos);
  }
  return hits;
}

/** Offsets [start,end) of string literals, template literals and comments in JS/TS source. */
function jsSpans(src) {
  const spans = [];
  const n = src.length;
  let i = 0;
  let lastSig = '';
  while (i < n) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') {
      const s = i;
      i += 2;
      while (i < n && src[i] !== '\n') i += 1;
      spans.push([s, i]);
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const s = i;
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i = Math.min(n, i + 2);
      spans.push([s, i]);
      lastSig = ';';
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      const s = i;
      i += 1;
      while (i < n) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === quote) { i += 1; break; }
        if (quote !== '`' && src[i] === '\n') break;
        i += 1;
      }
      spans.push([s, i]);
      lastSig = quote === '`' ? ')' : '"';
      continue;
    }
    if (c === '/') {
      if (REGEX_PRECEDER.has(lastSig)) {
        const s = i;
        i += 1;
        let inClass = false;
        while (i < n) {
          const d = src[i];
          if (d === '\\') { i += 2; continue; }
          if (d === '[') inClass = true;
          else if (d === ']') inClass = false;
          else if (d === '/' && !inClass) { i += 1; break; }
          else if (d === '\n') break;
          i += 1;
        }
        while (i < n && /[a-z]/i.test(src[i])) i += 1;
        lastSig = ')';
        continue;
      }
      lastSig = '/';
      i += 1;
      continue;
    }
    if (!/\s/.test(c)) lastSig = c;
    i += 1;
  }
  return spans;
}

/** All findings for one in-scope file's content. */
function fileFindings(rel, text, mode, ctx) {
  const hits = [];
  if (mode === 'js') {
    const starts = lineStarts(text);
    for (const [s, e] of jsSpans(text)) {
      const buf = transformText(text.slice(s, e));
      for (const pos of scanBuffer(buf, s, starts, ctx)) hits.push(pos);
    }
  } else {
    const starts = lineStarts(text);
    const buf = transformText(text);
    for (const pos of scanBuffer(buf, 0, starts, ctx)) hits.push(pos);
  }
  // De-duplicate by position (a pair and a handle may overlap), then sort by line/col.
  const seen = new Set();
  const unique = [];
  for (const pos of hits) {
    const key = `${pos.line}:${pos.col}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(pos);
  }
  unique.sort((a, b) => (a.line - b.line) || (a.col - b.col));
  return unique.map((pos) => ({ path: rel, rule: 'person-name', line: pos.line, col: pos.col }));
}

// ---------------------------------------------------------------------------------------------
// Allowlist
// ---------------------------------------------------------------------------------------------

function loadAllowlist(root) {
  const file = path.join(root, ALLOWLIST_RELATIVE);
  if (!fs.existsSync(file)) return { placeholders: new Set(), entries: [], file };
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new UnjudgeableError(`could not read ${ALLOWLIST_RELATIVE}: ${error.message}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)
      || !Array.isArray(raw.placeholders) || !Array.isArray(raw.paths)) {
    throw new UnjudgeableError(`malformed ${ALLOWLIST_RELATIVE}: expected { placeholders: [], paths: [] }`);
  }
  const placeholders = new Set();
  for (const item of raw.placeholders) {
    if (typeof item === 'string') placeholders.add(item.toLowerCase().replace(/\s+/g, ' ').trim());
  }
  return { placeholders, entries: raw.paths, file };
}

function globToRe(glob) {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

function allowlistMatcher(entry) {
  const target = String(entry && entry.path || '');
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
  if (opts.mode === 'staged') return { files: stagedPaths(root), read: (rel) => contentAt(root, `:${rel}`) };
  if (opts.mode === 'paths') return { files: opts.paths.slice(), read: (rel) => readDisk(root, rel) };
  const files = treePaths(root, opts.rev);
  const read = opts.rev ? (rel) => contentAt(root, `${opts.rev}:${rel}`) : (rel) => readDisk(root, rel);
  return { files, read };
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
  let given;
  let surnames;
  try {
    listing = collectFiles(opts.root, opts);
    allow = loadAllowlist(opts.root);
    given = loadWords(GIVEN_NAMES_FILE);
    surnames = loadWords(SURNAMES_FILE);
  } catch (error) {
    process.stderr.write(`[${LINT_NAME}] could not judge: ${error.message}\n`);
    return 2;
  }

  const ctx = { placeholders: allow.placeholders, given, surnames };

  const findings = [];
  const warnings = [];

  const matchers = [];
  for (const entry of allow.entries) {
    const reason = typeof (entry && entry.reason) === 'string' ? entry.reason.trim() : '';
    if (reason.length < MIN_REASON) {
      findings.push({ path: String(entry && entry.path || ''), rule: 'allowlist-invalid', detail: 'reason missing or < 20 chars' });
      continue;
    }
    matchers.push({ entry, match: allowlistMatcher(entry), hits: 0 });
  }

  const inScope = listing.files.filter((rel) => scopeOf(rel) !== null);
  const contentCache = new Map();
  const readCached = (rel) => {
    if (!contentCache.has(rel)) contentCache.set(rel, listing.read(rel));
    return contentCache.get(rel);
  };

  for (const rel of inScope) {
    const permitted = matchers.find((m) => m.match(rel));
    if (permitted) { permitted.hits += 1; continue; }
    const text = readCached(rel);
    if (text === null) throw new UnjudgeableError(`could not read ${rel}`);
    if (text.includes('\0')) continue; // a binary blob; nothing text-shaped to judge
    const mode = scopeOf(rel).mode;
    for (const finding of fileFindings(rel, text, mode, ctx)) findings.push(finding);
  }

  if (opts.mode === 'tree') {
    for (const m of matchers) {
      if (m.hits === 0) warnings.push({ path: String(m.entry && m.entry.path || ''), rule: 'allowlist-stale', detail: 'matches no in-scope file' });
    }
  }

  findings.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : (a.line - b.line) || (a.col - b.col)));

  const byRule = {};
  for (const f of findings) byRule[f.rule] = (byRule[f.rule] || 0) + 1;
  const verdict = findings.length ? 'findings' : 'clean';

  for (const f of findings) {
    const loc = typeof f.line === 'number' ? `${f.path}:${f.line}` : f.path;
    process.stdout.write(`${loc} ${f.rule} col ${f.col || 0}\n`);
  }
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

module.exports = {
  scopeOf, pairFires, jsSpans, transformText, scanBuffer, fileFindings, STOP_WORDS,
  parseArgs, loadWords, GIVEN_NAMES_FILE, SURNAMES_FILE, run,
};
