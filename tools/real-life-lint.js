#!/usr/bin/env node
'use strict';

// real-life-lint: a generic, dependency-free guard that refuses NEW real-life examples in tests,
// fixtures and code. The owner rule: no real people, places (or the owner's region), personal
// events, employers/code names, captured chat/email/Slack, real financial figures or generic
// business scenarios, unless the owner approved that one example.
//
// This file carries only PUBLIC, committable data: a GeoNames-derived place DIGEST
// (tools/real-life-lint/places.digest.json -- salted hashes, never a name), generic name lists
// (shared with tools/person-name-lint.js) and HASHED business/event phrases (never spelled).
// The PRIVATE term family reads an out-of-repo hashed-term file on the owner's machine
// (tools/real-life-terms.js; never committed), and approvals (tools/real-life-lint/approvals.js)
// honour one owner-approved (path, family, value) at a time.
//
// Families (tier `block` fails the commit; `rank` only prints with a ` [rank]` suffix and never
// changes the exit code):
//   people      person-name-lint pairFires, in JS string/comment spans (whole text otherwise).  T,C block / D rank
//   place       hashed-terms digest, class `place` (places.digest.json minus places-stop.txt).    T block / C rank
//   event       hashed-terms digest, class `event`.                                               T block / C rank
//   business    hashed-terms digest, class `business`.                                            T block / C rank
//   transcript  line regexes: chat turns, From: headers, Slack permalinks/mentions.               T block
//   money       a money figure near a `moneyContext` digest hit (same line, +/-60 chars).         T,C block
//   private     the owner's out-of-repo hashed terms (tools/real-life-terms.js). Zero tolerance on
//               the judged lines: ADDED lines only in --staged (and --paths). In --tree it is
//               REPORT-ONLY -- a count line and `families.private`, never a row, never a
//               hit on the exit code (a tree carries the owner's pre-existing hits everywhere).   T,C,D block
//
// The digest families share ONE token pass per file (`scanDigests`).
//
// A finding is `<path>:<line> real-life <family> col <n>[ [rank]]` -- the matched value is NEVER
// printed (it stays in memory for the later approvals pass, as its internal `valueSha256`).
//
// Usage:
//   node tools/real-life-lint.js --staged [--root DIR] [--json]
//   node tools/real-life-lint.js --tree [--rev REV] [--root DIR] [--json]
//   node tools/real-life-lint.js <paths...> [--json]
//   node tools/real-life-lint.js --write-baseline [--root DIR]
//   node tools/real-life-lint.js build-phrases --from FILE [--out FILE]
//   node tools/real-life-lint.js approve --path P --family F (--value-stdin | --line N) --owner-words "WORDS"
//   node tools/real-life-lint.js approvals --verify
//   (--phrases FILE overrides the hashed-phrase list; --places FILE the places digest;
//    --places-stop FILE the stop digests; all three are used by tests. REAL_LIFE_TERMS_FILE
//    overrides the private terms path; REAL_LIFE_BASE_REF the merge base approvals compare against.)
//
// `--json` writes EXACTLY one JSON document to stdout; every human line (finding rows, ratchet
// warnings, the private summary) goes to stderr, so a caller can `JSON.parse` the stdout.
//
// Exit codes: 0 clean, 1 finding, 2 could not judge (precedence 2 > 1 > 0).

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const nameLint = require('./person-name-lint.js');
const hashedTerms = require('./privacy/hashed-terms.js');
const buildPlaces = require('./real-life-lint/build-places.js');
const approvalsClient = require('./real-life-lint/approvals.js');
const realLifeTerms = require('./real-life-terms.js');

const LINT_NAME = 'real-life';
const DIR = path.join(__dirname, 'real-life-lint');
const VENDORED_FILE = path.join(DIR, 'vendored.json');
const PLACES_DIGEST_FILE = path.join(DIR, 'places.digest.json');
const PLACES_STOP_FILE = path.join(DIR, 'places-stop.txt');
const PHRASES_FILE = path.join(DIR, 'phrases.digest.json');
const BASELINE_RELATIVE = path.join('lint', 'real-life-baseline.json');
const PERSON_ALLOW_RELATIVE = path.join('lint', 'person-name.allow.json');
const PRIVATE_TERMS_ENV = 'REAL_LIFE_TERMS_FILE';
const APPROVALS_BASE_ENV = 'REAL_LIFE_BASE_REF';
const PRIVATE_REQUIRED_CONFIG = 'memda.realLifeTermsRequired';
const SCHEMA = 'real-life-report/1';
const MIN_REASON = 20;

const CODE_EXTS = new Set(['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts']);
const DOC_EXTS = new Set(['md', 'markdown', 'mdx', 'rst']);
const TEST_SEGMENTS = new Set(['tests', 'tests-integration', 'tests-e2e', 'tests-slow', 'test',
  'fixtures', '__fixtures__', 'golden', 'benchmarks', '__tests__']);
const TEST_FILE_RE = /\.(?:test|spec)\./i;

const PAIR_RE = new RegExp(
  String.raw`(?<![\p{L}\p{N}_])(\p{Lu}[\p{Ll}\p{M}]+)(?:[ \t]{1,4}\p{Lu}\.)?[ \t]{1,4}(\p{Lu}[\p{Ll}\p{M}]+)(?![\p{L}\p{N}_])`,
  'gu',
);
const HANDLE_RE = /(?<![\p{L}\p{N}._'’‐-])([A-Za-z][A-Za-z0-9_'’-]*)\.([A-Za-z][A-Za-z0-9_'’-]*)@/gu;
const FIRST_WORD_CHAR_RE = /[\p{L}\p{N}]/u;
const MONEY_RE = /\$\d{1,3}(?:,\d{3})+(?:\.\d{2})?|\b\d+(?:\.\d+)?\s?(?:M|B|million|billion)\b/g;

class UsageError extends Error {}
class UnjudgeableError extends Error {}

// ---------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------

function extOf(rel) {
  const base = rel.slice(rel.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot < 0 ? '' : base.slice(dot + 1).toLowerCase();
}

function lineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) if (text[i] === '\n') starts.push(i + 1);
  return starts;
}

function posOf(starts, offset) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid; else hi = mid - 1;
  }
  return { line: lo + 1, col: offset - starts[lo] + 1 };
}

function firstWordCol(line) {
  const i = line.search(FIRST_WORD_CHAR_RE);
  return i < 0 ? 1 : i + 1;
}

function dedupeByPos(hits) {
  const seen = new Set();
  const out = [];
  for (const h of hits) {
    const key = `${h.line}:${h.col}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(h);
  }
  out.sort((a, b) => (a.line - b.line) || (a.col - b.col));
  return out;
}

/** Translate a glob to an anchored regex. A `**` wildcard crosses `/` and matches zero or more
 * leading path segments (so `vendor` under any depth is covered). */
function globToRe(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i += 1;
        if (glob[i + 1] === '/') { i += 1; re += '(?:.*/)?'; } else { re += '.*'; }
        continue;
      }
      re += '[^/]*';
      continue;
    }
    if (c === '?') { re += '[^/]'; continue; }
    re += '.+^${}()|[]\\'.includes(c) ? `\\${c}` : c;
  }
  return new RegExp(`^${re}$`);
}

// ---------------------------------------------------------------------------------------------
// git plumbing (mirrors tools/person-name-lint.js)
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

function stagedPaths(root) {
  const out = git(root, ['diff', '--cached', '--name-status', '-z', '--diff-filter=ACMR', '-M', '-C']);
  const tokens = out.split('\0');
  const files = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const status = tokens[i];
    if (!status) continue;
    const kind = status[0];
    if (kind === 'R' || kind === 'C') { i += 2; files.push(tokens[i]); } else { i += 1; files.push(tokens[i]); }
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

/** The ADDED new-file line numbers of a `git diff --cached -U0` stream, per file. With zero context
 * every line of a hunk's new range is an addition, so `+<start>,<count>` gives lines start..start+count-1.
 * A rename's new path is the `+++ b/<path>` target; GIT_INDEX_FILE is honoured by git itself. */
function parseAddedLines(diffText) {
  const map = new Map();
  let file = null;
  for (const raw of String(diffText).split('\n')) {
    if (raw.startsWith('+++ ')) {
      let target = raw.slice(4).trim();
      if (target === '/dev/null') { file = null; continue; }
      if (target.startsWith('b/')) target = target.slice(2);
      file = target;
      if (!map.has(file)) map.set(file, new Set());
      continue;
    }
    const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(raw);
    if (match && file) {
      const start = Number(match[1]);
      const count = match[2] === undefined ? 1 : Number(match[2]);
      for (let offset = 0; offset < count; offset += 1) map.get(file).add(start + offset);
    }
  }
  return map;
}

function stagedAddedLines(root) {
  // `-c core.quotePath=false` keeps a non-ASCII path literal, so the `+++ b/<path>` this parser reads
  // equals the path `stagedPaths` reports (the repo's convention -- see tools/privacy/added-lines.js).
  // A path that still fails to parse simply has no entry in the map, and the caller then judges EVERY
  // line of it -- a narrowing may never read less than the file, so a parse miss fails closed.
  const diff = git(root, ['-c', 'core.quotePath=false', 'diff', '--cached', '-U0', '--no-color', '--no-ext-diff', '--diff-filter=ACMR']);
  return parseAddedLines(diff);
}

// ---------------------------------------------------------------------------------------------
// Scope and the vendored excluded-path globs
// ---------------------------------------------------------------------------------------------

let vendoredCache = null;

function vendoredMatchers() {
  if (vendoredCache) return vendoredCache;
  let globs = [];
  try {
    const raw = JSON.parse(fs.readFileSync(VENDORED_FILE, 'utf8'));
    if (raw && Array.isArray(raw.globs)) globs = raw.globs;
  } catch {
    globs = [];
  }
  vendoredCache = globs.map(globToRe);
  return vendoredCache;
}

function isExcluded(rel) {
  return vendoredMatchers().some((re) => re.test(rel));
}

/** 'T' (tests/fixtures), 'D' (docs/markdown), 'C' (other text) or null (excluded/binary). */
function scopeOf(rel) {
  if (typeof rel !== 'string' || rel === '') return null;
  if (isExcluded(rel)) return null;
  const segments = rel.split('/');
  const base = segments[segments.length - 1];
  if (TEST_FILE_RE.test(base)) return 'T';
  for (const segment of segments) if (TEST_SEGMENTS.has(segment)) return 'T';
  if (segments[0] === 'docs' || DOC_EXTS.has(extOf(rel))) return 'D';
  return 'C';
}

// ---------------------------------------------------------------------------------------------
// Family detectors
// ---------------------------------------------------------------------------------------------

function regionsFor(text, relPath) {
  return CODE_EXTS.has(extOf(relPath)) ? nameLint.jsSpans(text) : [[0, text.length]];
}

function pairIsPlaceholder(placeholders, a, b) {
  const key = `${a} ${b}`.toLowerCase().replace(/\s+/g, ' ').trim();
  return placeholders.has(key);
}

function detectPeople(text, ctx) {
  const starts = lineStarts(text);
  const hits = [];
  for (const [s, e] of regionsFor(text, ctx.relPath)) {
    const buf = nameLint.transformText(text.slice(s, e));
    for (const m of buf.matchAll(PAIR_RE)) {
      if (pairIsPlaceholder(ctx.placeholders, m[1], m[2])) continue;
      if (!nameLint.pairFires(ctx.given, ctx.surnames, m[1], m[2])) continue;
      const pos = posOf(starts, s + m.index);
      hits.push({ line: pos.line, col: pos.col, value: m[0] });
    }
    for (const m of buf.matchAll(HANDLE_RE)) {
      if (pairIsPlaceholder(ctx.placeholders, m[1], m[2])) continue;
      if (!nameLint.pairFires(ctx.given, ctx.surnames, m[1], m[2])) continue;
      const pos = posOf(starts, s + m.index);
      hits.push({ line: pos.line, col: pos.col, value: `${m[1]}.${m[2]}@` });
    }
  }
  return dedupeByPos(hits);
}

// --- hashed digest scanning ---------------------------------------------------------------
//
// The `place`, `event`, `business` and `moneyContext` families all match through ONE shared pass
// over a file's tokens: `scanDigests` folds the text exactly as tools/privacy/hashed-terms.js does
// (same NFKC/confusables skeleton, lower-case, 1..3-token windows, space-joined + concatenated
// spellings) and tests each window against every loaded digest. It mirrors `hashedTerms.scanText`'s
// semantics rather than wrapping it, for what the shared helper cannot offer: it tests SEVERAL
// digests (places and phrases carry different salts) in a single token pass, and it carries the
// three speed-ups the tree run needs -- a memoised salted hash, an FNV-1a pre-filter and a
// token/char-length bound -- none of which `scanText` exposes.

const SHA256_RE = /^[0-9a-f]{64}$/;
const MEMO_LIMIT = 1 << 20;
// Measurement seam for the tree-run speed-up (all four steps default ON). Set REAL_LIFE_SCAN_MEMO /
// REAL_LIFE_SCAN_PREFILTER / REAL_LIFE_SCAN_LENGTH / REAL_LIFE_SCAN_STARTERS to `0` to switch one
// off, so a slow tree run can be attributed to a single step without editing code. `scanDigests`'
// own opts win over these.
const SCAN_MEMO = process.env.REAL_LIFE_SCAN_MEMO !== '0';
const SCAN_PREFILTER = process.env.REAL_LIFE_SCAN_PREFILTER !== '0';
const SCAN_LENGTH = process.env.REAL_LIFE_SCAN_LENGTH !== '0';
const SCAN_STARTERS = process.env.REAL_LIFE_SCAN_STARTERS !== '0';

// The FNV-1a helpers live next to the digest writer (build-places) so both sides hash `salt + form`
// identically: `fnv1a32` starts the state, `fnvContinue` extends a state through another string with
// no `salt + form` string built (`fnvContinue(fnv1a32(a), b) === fnv1a32(a + b)`). Both are a cheap
// reject test only: the 64-hex digest stays the source of truth, so a collision costs one extra
// sha256 and can never hide a match. They hash a salted form whose salt is public, so they leak no
// more than the sha256 they guard (whoever holds the salt can hash a candidate spelling either way).
const fnv1a32 = buildPlaces.fnv1a32;
const fnvContinue = buildPlaces.fnvContinue;

/** Read one digest file into a scan index. The header bounds are optional (a bare
 * `{version,salt,terms}` works); a missing bound means "do not filter on it". `family` names the
 * source family a digest belongs to (`private` for the owner's out-of-repo terms), so a hit from a
 * digest whose class vocabulary OVERLAPS the class families is still attributed to the right family. */
function loadDigestFile(file, family = null) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const doc = hashedTerms.parseDoc(raw, `the hashed-term list ${path.basename(file)}`);
  const index = new Map();
  for (const term of doc.terms) if (!index.has(term.sha256)) index.set(term.sha256, term);
  const num = (value, fallback) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);
  const hashes = (value) => (Array.isArray(value) && value.length ? new Set(value.map((n) => Number(n) >>> 0)) : null);
  return {
    salt: doc.salt,
    index,
    family,
    fnv: hashes(raw.fnv),
    // `starters` holds FNV(salt + first-token) for every stored form, so a scan skips a position that
    // begins no term (the great majority) before hashing any window. Null when the header omits it.
    starters: hashes(raw.starters),
    fnvSeed: fnv1a32(doc.salt),
    minTokens: num(raw.minTokens, 1),
    maxTokens: num(raw.maxTokens, hashedTerms.MAX_NGRAM),
    minChars: num(raw.minChars, 0),
    maxChars: num(raw.maxChars, Infinity),
    memo: new Map(),
    starterMemo: new Map(),
  };
}

/** Does any term of `digest` start with `token`? Memoised per digest, since starter FNV over the
 * token repeats constantly across lines and files (the repo's vocabulary is small next to its
 * text). A miss skips every window at the position. */
function starterHas(digest, token) {
  if (digest.starters === null) return true;
  let hit = digest.starterMemo.get(token);
  if (hit === undefined) {
    hit = digest.starters.has(fnvContinue(digest.fnvSeed, token));
    if (digest.starterMemo.size >= MEMO_LIMIT) digest.starterMemo.clear();
    digest.starterMemo.set(token, hit);
  }
  return hit;
}

/** The digests stopped for this repo: `<sha256>\t<reason>` lines (comments start `#`). */
function loadStopDigests(stopPath) {
  const set = new Set();
  if (!fs.existsSync(stopPath)) return set;
  for (const raw of fs.readFileSync(stopPath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const digest = line.split('\t')[0].trim();
    if (SHA256_RE.test(digest)) set.add(digest);
  }
  return set;
}

/** Test one window spelling against one digest and, on a hit, append a finding. */
function matchForm(form, digest, line, len, out, seen, flags) {
  if (flags.length && (len < digest.minTokens || len > digest.maxTokens
    || form.length < digest.minChars || form.length > digest.maxChars)) return;
  if (flags.prefilter && digest.fnv !== null && !digest.fnv.has(fnvContinue(digest.fnvSeed, form))) return;
  let hash;
  if (flags.memo) hash = digest.memo.get(form);
  if (hash === undefined) {
    hash = hashedTerms.digestOf(digest.salt, form);
    if (flags.memo) {
      if (digest.memo.size >= MEMO_LIMIT) digest.memo.clear();
      digest.memo.set(form, hash);
    }
  }
  const term = digest.index.get(hash);
  if (!term) return;
  const key = `${line}\u0000${hash}`;
  if (seen.has(key)) return;
  seen.add(key);
  out.push({
    line: line + 1, rule: hashedTerms.RULE_ID, termId: term.id, class: term.class,
    family: digest.family || null, value: form,
  });
}

/** Every digest finding in `text`, one per (line, matched digest), across all `digests`.
 *
 * Four speed-ups make the tree run tolerable; each is a pure reject test, so switching it off can
 * add work but never change the result (measured with the REAL_LIFE_SCAN_* seam):
 *   starters  -- one FNV(salt + first-token) per position; a position that starts no term skips all
 *                its windows (the great majority of positions).
 *   length    -- a window outside a digest's [minTokens,maxTokens] / [minChars,maxChars] is skipped.
 *   prefilter -- FNV(salt + form) must be in the digest's committed set before sha256 is computed.
 *   memo      -- the salted sha256 of a spelling is computed once per digest per run (the digest's
 *                `memo` map outlives one file, so a repeated token is free).
 */
function scanDigests(text, digests, opts = {}) {
  if (!digests || digests.length === 0) return [];
  const flags = {
    memo: opts.memoize !== undefined ? opts.memoize : SCAN_MEMO,
    prefilter: opts.prefilter !== undefined ? opts.prefilter : SCAN_PREFILTER,
    length: opts.lengthFilter !== undefined ? opts.lengthFilter : SCAN_LENGTH,
    starters: opts.starters !== undefined ? opts.starters : SCAN_STARTERS,
  };
  const out = [];
  const seen = new Set();
  const n = digests.length;
  const active = new Array(n); // per-position: does this digest have a term starting here?
  const lines = String(text === undefined || text === null ? '' : text).split('\n');
  for (let line = 0; line < lines.length; line += 1) {
    const tokens = hashedTerms.tokensOf(lines[line]);
    for (let start = 0; start < tokens.length; start += 1) {
      const first = tokens[start];
      let any = false;
      for (let d = 0; d < n; d += 1) {
        const digest = digests[d];
        const hit = !flags.starters || starterHas(digest, first);
        active[d] = hit;
        if (hit) any = true;
      }
      if (!any) continue;
      const maxLen = Math.min(hashedTerms.MAX_NGRAM, tokens.length - start);
      let joined = first;
      let concat = first;
      for (let len = 1; len <= maxLen; len += 1) {
        if (len > 1) {
          const tok = tokens[start + len - 1];
          joined += ` ${tok}`;
          concat += tok;
        }
        for (let d = 0; d < n; d += 1) if (active[d]) matchForm(joined, digests[d], line, len, out, seen, flags);
        if (concat !== joined) {
          for (let d = 0; d < n; d += 1) if (active[d]) matchForm(concat, digests[d], line, len, out, seen, flags);
        }
      }
    }
  }
  return out;
}

/** One shared digest scan per file, memoised on the ctx (all digest families read it). */
function digestHitsOf(ctx) {
  if (ctx.digestHits === undefined) {
    ctx.digestHits = ctx.digests && ctx.digests.length ? scanDigests(ctx.text, ctx.digests) : [];
  }
  return ctx.digestHits;
}

function digestDetect(klass) {
  return function detect(text, ctx) {
    const lines = text.split('\n');
    const hits = [];
    for (const found of digestHitsOf(ctx)) {
      if (found.class !== klass || found.family === 'private') continue;
      hits.push({ line: found.line, col: firstWordCol(lines[found.line - 1] || ''), value: found.value });
    }
    return dedupeByPos(hits);
  };
}

/** The `private` family: the owner's out-of-repo terms, matched through the shared digest pass. Judged
 * on ADDED lines only when the run is index-backed (`ctx.addedLines` is a Set of new-file line
 * numbers); a tree/paths run judges every line. Zero tolerance -- no baseline, no rank tier. */
function detectPrivate(text, ctx) {
  const lines = text.split('\n');
  const hits = [];
  for (const found of digestHitsOf(ctx)) {
    if (found.family !== 'private') continue;
    if (ctx.addedLines && !ctx.addedLines.has(found.line)) continue;
    hits.push({ line: found.line, col: firstWordCol(lines[found.line - 1] || ''), value: found.value });
  }
  return dedupeByPos(hits);
}

const TRANSCRIPT_RULES = [
  { re: /^(?:Human|Assistant|User):\s/ },
  {
    re: /^From:\s.+<[^@\s>]+@([^>\s]+)>/,
    exempt: (m) => {
      const domain = m[1].toLowerCase();
      return domain === 'example.com' || domain === 'example.org' || domain === 'example.net'
        || domain.endsWith('.example') || domain.endsWith('.test') || domain.endsWith('.invalid');
    },
  },
  {
    re: /https?:\/\/([a-z0-9-]+)\.slack\.com\/archives\//,
    exempt: (m) => ['example', 'acme', 'test', 'workspace'].includes(m[1].toLowerCase()),
  },
  {
    re: /<@(U[A-Z0-9]{8,})>/,
    exempt: (m) => m[1].includes('EXAMPLE') || /^(.)\1*$/.test(m[1].slice(1)),
  },
];

function detectTranscript(text) {
  const hits = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    for (const rule of TRANSCRIPT_RULES) {
      const m = rule.re.exec(line);
      if (!m) continue;
      if (rule.exempt && rule.exempt(m, line)) continue;
      hits.push({ line: i + 1, col: m.index + 1, value: m[0] });
      break;
    }
  }
  return hits;
}

function detectMoney(text, ctx) {
  if (!ctx.digests || ctx.digests.length === 0) return [];
  const hits = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    MONEY_RE.lastIndex = 0;
    let m;
    while ((m = MONEY_RE.exec(line)) !== null) {
      const start = Math.max(0, m.index - 60);
      const end = Math.min(line.length, m.index + m[0].length + 60);
      const found = scanDigests(line.slice(start, end), ctx.digests);
      if (found.some((f) => f.class === 'moneyContext')) {
        hits.push({ line: i + 1, col: m.index + 1, value: m[0] });
      }
      if (MONEY_RE.lastIndex === m.index) MONEY_RE.lastIndex += 1;
    }
  }
  return dedupeByPos(hits);
}

// `familyRegistry` is the seam a private family is pushed onto: `{id, detect(text, ctx), tiers}`.
// A family with `baseline: false` never enters lint/real-life-baseline.json (the private family is
// zero-tolerance: every hit on a judged line blocks, and --write-baseline never records it).
const familyRegistry = [
  { id: 'people', tiers: { T: 'block', C: 'block', D: 'rank' }, detect: detectPeople },
  { id: 'place', tiers: { T: 'block', C: 'rank', D: null }, detect: digestDetect('place') },
  { id: 'event', tiers: { T: 'block', C: 'rank', D: null }, detect: digestDetect('event') },
  { id: 'business', tiers: { T: 'block', C: 'rank', D: null }, detect: digestDetect('business') },
  { id: 'transcript', tiers: { T: 'block', C: null, D: null }, detect: detectTranscript },
  { id: 'money', tiers: { T: 'block', C: 'block', D: null }, detect: detectMoney },
  { id: 'private', tiers: { T: 'block', C: 'block', D: 'block' }, detect: detectPrivate, baseline: false },
];

/** The (path, family, valueSha256) identity of an approval entry -- the one key the client verifies. */
function approvalKeyFor(relPath, family, valueSha256) {
  if (!relPath || !family || !valueSha256) return null;
  return `${relPath}\u0000${family}\u0000${valueSha256}`;
}

/**
 * Mark findings whose (path, family, valueSha256) an honoured approval covers. `approvals.honoured` is a
 * Map of that key -> entry id (offline entries trusted at the merge base, plus CTM-verified new ones).
 * A finding's `valueSha256` stays in memory: it is never printed and never put in the JSON report.
 */
function applyApprovals(findings, approvals, ctx = {}) {
  if (!approvals || !approvals.honoured || approvals.honoured.size === 0) return findings;
  for (const finding of findings) {
    if (!finding || !finding.valueSha256) continue;
    const key = approvalKeyFor(finding.path, finding.family, finding.valueSha256);
    if (!key) continue;
    const id = approvals.honoured.get(key);
    if (id) {
      finding.approved = true;
      finding.approvalId = id;
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------------------------
// Resource loading
// ---------------------------------------------------------------------------------------------

function loadPersonPlaceholders(root) {
  const file = path.join(root, PERSON_ALLOW_RELATIVE);
  if (!fs.existsSync(file)) return new Set();
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new UnjudgeableError(`could not read ${PERSON_ALLOW_RELATIVE}: ${error.message}`);
  }
  const placeholders = new Set();
  if (raw && Array.isArray(raw.placeholders)) {
    for (const item of raw.placeholders) {
      if (typeof item === 'string') placeholders.add(item.toLowerCase().replace(/\s+/g, ' ').trim());
    }
  }
  return placeholders;
}

function loadResources(opts, root) {
  const resources = { status: {}, reasons: {}, digests: [] };
  try {
    resources.given = nameLint.loadWords(nameLint.GIVEN_NAMES_FILE);
    resources.surnames = nameLint.loadWords(nameLint.SURNAMES_FILE);
    resources.placeholders = loadPersonPlaceholders(root);
    resources.status.people = true;
  } catch (error) {
    resources.status.people = false;
    resources.reasons.people = error.message;
  }
  try {
    const place = loadDigestFile(opts.placesPath || PLACES_DIGEST_FILE);
    for (const digest of loadStopDigests(opts.stopPath || PLACES_STOP_FILE)) place.index.delete(digest);
    resources.place = place;
    resources.digests.push(place);
    resources.status.place = true;
  } catch (error) {
    resources.status.place = false;
    resources.reasons.place = error.message;
  }
  try {
    resources.digest = loadDigestFile(opts.phrasesPath || PHRASES_FILE);
    resources.digests.push(resources.digest);
    resources.status.event = true;
    resources.status.business = true;
    resources.status.money = true;
  } catch (error) {
    resources.status.event = false;
    resources.status.business = false;
    resources.status.money = false;
    resources.reasons.event = error.message;
    resources.reasons.business = error.message;
    resources.reasons.money = error.message;
  }
  resources.status.transcript = true;
  try {
    const priv = loadDigestFile(privateTermsPath(opts), 'private');
    resources.private = priv;
    resources.digests.push(priv);
    resources.status.private = true;
    resources.privateRequired = false;
  } catch (error) {
    resources.status.private = false;
    resources.reasons.private = (error && error.message) || 'unreadable';
    // The config decides only when the file is missing: required -> exit 2, else a warning.
    resources.privateRequired = gitConfigBool(root, PRIVATE_REQUIRED_CONFIG);
  }
  return resources;
}

/** The private terms file path: env override, else `${XDG_CONFIG_HOME:-~/.config}/ctm-memda/real-life/.terms.json`. */
function privateTermsPath(opts = {}) {
  if (typeof opts.termsPath === 'string' && opts.termsPath !== '') return opts.termsPath;
  const envPath = process.env[PRIVATE_TERMS_ENV];
  if (typeof envPath === 'string' && envPath !== '') return envPath;
  return realLifeTerms.defaultTermsPath();
}

/** `git config --bool <key>` in `root`: true only for a truthy boolean (false when unset/unreadable). */
function gitConfigBool(root, key) {
  try {
    return git(root, ['config', '--bool', key]).trim() === 'true';
  } catch {
    return false; // expected: an unset key (or a non-repo fixture) means "not required"
  }
}

let defaultCache = null;
function defaultResources() {
  if (defaultCache) return defaultCache;
  defaultCache = loadResources({}, repoRoot());
  return defaultCache;
}

function repoRoot() {
  return require('../packages/shared/repo-root.js').resolveRepoRoot(__dirname);
}

// ---------------------------------------------------------------------------------------------
// Detection driver
// ---------------------------------------------------------------------------------------------

function ctxFor(relPath, scope, resources, text, addedLines) {
  return {
    relPath,
    scope,
    text,
    given: resources.given,
    surnames: resources.surnames,
    placeholders: resources.placeholders || new Set(),
    digests: resources.digests || [],
    addedLines,
  };
}

/** All findings for one file's text. `value` is in memory only -- never printed. */
function detectGeneric(text, opts = {}) {
  const relPath = typeof opts.relPath === 'string' ? opts.relPath : '';
  const scope = opts.scope || scopeOf(relPath) || 'C';
  const resources = opts.resources || defaultResources();
  const ctx = ctxFor(relPath, scope, resources, text, opts.addedLines);
  const out = [];
  for (const family of familyRegistry) {
    const tier = family.tiers[scope];
    if (!tier) continue;
    if (!resources.status[family.id]) continue;
    for (const hit of family.detect(text, ctx)) {
      out.push({ line: hit.line, col: hit.col, family: family.id, tier, value: hit.value });
    }
  }
  return out;
}

function analyze(files, read, resources, opts = {}) {
  const findings = [];
  const countsByFile = {};
  const applicable = new Set();
  const inScope = [];
  for (const rel of files) {
    const scope = scopeOf(rel);
    if (!scope) continue;
    inScope.push(rel);
    const text = read(rel);
    if (text === null || text === undefined) throw new UnjudgeableError(`could not read ${rel}`);
    if (text.includes('\0')) continue;
    const addedLines = opts.addedLines ? opts.addedLines.get(rel) : undefined;
    const ctx = ctxFor(rel, scope, resources, text, addedLines);
    for (const family of familyRegistry) {
      const tier = family.tiers[scope];
      if (!tier) continue;
      applicable.add(family.id);
      if (!resources.status[family.id]) continue;
      for (const hit of family.detect(text, ctx)) {
        // The fingerprint (approvals.valueSha256Of) is INTERNAL: it never leaves the process in a
        // report, and exists only so the approvals pass can match a finding to an entry.
        findings.push({
          path: rel, line: hit.line, col: hit.col, family: family.id, tier, value: hit.value,
          valueSha256: approvalsClient.valueSha256Of(hit.value),
        });
        if (tier === 'block' && family.baseline !== false) {
          if (!countsByFile[rel]) countsByFile[rel] = {};
          countsByFile[rel][family.id] = (countsByFile[rel][family.id] || 0) + 1;
        }
      }
    }
  }
  return { findings, countsByFile, applicable, files: inScope };
}

// ---------------------------------------------------------------------------------------------
// Baseline
// ---------------------------------------------------------------------------------------------

function loadBaseline(root) {
  const file = path.join(root, BASELINE_RELATIVE);
  if (!fs.existsSync(file)) return null;
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new UnjudgeableError(`could not read ${BASELINE_RELATIVE}: ${error.message}`);
  }
  if (!raw || raw.version !== 1 || typeof raw.files !== 'object' || raw.files === null || Array.isArray(raw.files)) {
    throw new UnjudgeableError(`malformed ${BASELINE_RELATIVE}: expected { version: 1, files: {} }`);
  }
  return raw;
}

/** countsByFile `{rel: {family: count}}` vs a baseline `{version, files}`. */
function compareBaseline(countsByFile, baseline) {
  const baseFiles = (baseline && baseline.files) || {};
  const over = [];
  const tighten = [];
  const newFiles = [];
  for (const rel of Object.keys(countsByFile).sort()) {
    for (const family of Object.keys(countsByFile[rel]).sort()) {
      const count = countsByFile[rel][family];
      const has = Object.prototype.hasOwnProperty.call(baseFiles[rel] || {}, family);
      if (!has) {
        if (count > 0) newFiles.push({ path: rel, family, count });
      } else if (count > Number(baseFiles[rel][family])) {
        over.push({ path: rel, family, count, baseline: Number(baseFiles[rel][family]) });
      }
    }
  }
  for (const rel of Object.keys(baseFiles).sort()) {
    for (const family of Object.keys(baseFiles[rel] || {}).sort()) {
      const current = (countsByFile[rel] && countsByFile[rel][family]) || 0;
      if (current < Number(baseFiles[rel][family])) {
        tighten.push({ path: rel, family, count: current, baseline: Number(baseFiles[rel][family]) });
      }
    }
  }
  return { over, tighten, newFiles };
}

function writeBaseline(root, countsByFile) {
  const files = {};
  for (const rel of Object.keys(countsByFile).sort()) {
    files[rel] = {};
    for (const family of Object.keys(countsByFile[rel]).sort()) files[rel][family] = countsByFile[rel][family];
  }
  const file = path.join(root, BASELINE_RELATIVE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ version: 1, files }, null, 2)}\n`);
  return file;
}

// ---------------------------------------------------------------------------------------------
// build-phrases
// ---------------------------------------------------------------------------------------------

function runBuildPhrases(opts, io) {
  if (typeof opts.from !== 'string' || opts.from === '') {
    io.error('[real-life] build-phrases needs --from <file>\n');
    return 2;
  }
  let seed;
  try {
    seed = JSON.parse(fs.readFileSync(opts.from, 'utf8'));
  } catch (error) {
    io.error(`[real-life] could not read seed: ${error.message}\n`);
    return 2;
  }
  const out = opts.out || PHRASES_FILE;
  fs.mkdirSync(path.dirname(out), { recursive: true });
  // A rebuild empties the term list but KEEPS the existing salt, so the digests (and therefore the
  // committed file) are byte-stable across rebuilds of an unchanged seed. The salt is public; only
  // the phrases are secret, and they are never stored or printed.
  let carried = null;
  if (fs.existsSync(out)) {
    try {
      const current = JSON.parse(fs.readFileSync(out, 'utf8'));
      if (typeof current.salt === 'string' && /^[a-f0-9]{64}$/.test(current.salt)) {
        carried = { ...current, terms: [] };
      }
    } catch { /* unreadable/invalid: rebuild from a fresh salt */ }
    fs.rmSync(out);
  }
  if (carried) fs.writeFileSync(out, `${JSON.stringify(carried, null, 2)}\n`);
  // Counts only -- never a phrase.
  const summary = {};
  const allPhrases = [];
  for (const klass of ['event', 'business', 'moneyContext']) {
    const phrases = Array.isArray(seed[klass]) ? seed[klass] : [];
    summary[klass] = hashedTerms.addPhrases({ dataPath: out, klass, phrases });
    for (const phrase of phrases) allPhrases.push(phrase);
  }
  // Fold the scan header (FNV pre-filter, starter set, token/char bounds) onto the term list, the
  // same derived values build-places writes, so both digests expose the fast path. Header values are
  // salted hashes over the public salt -- no phrase is written.
  const doc = JSON.parse(fs.readFileSync(out, 'utf8'));
  const header = buildPlaces.digestHeader(doc.salt, allPhrases, doc.terms.length);
  fs.writeFileSync(out, `${JSON.stringify({ ...header, terms: doc.terms }, null, 2)}\n`);
  io.write('[real-life] build-phrases: '
    + Object.keys(summary).map((k) => `${k}=${summary[k].added}`).join(' ') + '\n');
  return 0;
}

// ---------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------

const USAGE = 'usage: node tools/real-life-lint.js [--staged | --tree [--rev <ref>] | <paths...>] [--root <dir>] [--json]\n'
  + '       node tools/real-life-lint.js --write-baseline [--root <dir>]\n'
  + '       node tools/real-life-lint.js build-phrases --from <file> [--out <file>]\n'
  + '       node tools/real-life-lint.js approve --path <P> --family <F> (--value-stdin | --line <N>) --owner-words "<exact words>"\n'
  + '       node tools/real-life-lint.js approvals --verify\n';

function parseArgs(argv) {
  const opts = {
    mode: null, rev: null, root: null, json: false, paths: [], command: null, from: null, out: null,
    phrasesPath: null, placesPath: null, stopPath: null, writeBaseline: false, help: false,
    verify: false, apPath: null, apFamily: null, valueStdin: false, apLine: null, ownerWords: null,
  };
  const setMode = (next) => {
    if (opts.mode && opts.mode !== next) throw new UsageError(`conflicting modes: --${opts.mode} and --${next}`);
    opts.mode = next;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--staged') setMode('staged');
    else if (arg === '--tree') setMode('tree');
    else if (arg === '--rev') { opts.rev = argv[i += 1]; if (opts.rev === undefined) throw new UsageError('--rev needs a value'); setMode('tree'); }
    else if (arg === '--root') { opts.root = argv[i += 1]; if (opts.root === undefined) throw new UsageError('--root needs a value'); }
    else if (arg === '--json') opts.json = true;
    else if (arg === '--write-baseline') opts.writeBaseline = true;
    else if (arg === '--phrases') { opts.phrasesPath = argv[i += 1]; if (opts.phrasesPath === undefined) throw new UsageError('--phrases needs a value'); }
    else if (arg === '--places') { opts.placesPath = argv[i += 1]; if (opts.placesPath === undefined) throw new UsageError('--places needs a value'); }
    else if (arg === '--places-stop') { opts.stopPath = argv[i += 1]; if (opts.stopPath === undefined) throw new UsageError('--places-stop needs a value'); }
    else if (arg === '--from') { opts.from = argv[i += 1]; if (opts.from === undefined) throw new UsageError('--from needs a value'); }
    else if (arg === '--out') { opts.out = argv[i += 1]; if (opts.out === undefined) throw new UsageError('--out needs a value'); }
    else if (arg === '--path') { opts.apPath = argv[i += 1]; if (opts.apPath === undefined) throw new UsageError('--path needs a value'); }
    else if (arg === '--family') { opts.apFamily = argv[i += 1]; if (opts.apFamily === undefined) throw new UsageError('--family needs a value'); }
    else if (arg === '--value-stdin') opts.valueStdin = true;
    else if (arg === '--line') { opts.apLine = Number(argv[i += 1]); if (!Number.isInteger(opts.apLine)) throw new UsageError('--line needs an integer'); }
    else if (arg === '--owner-words') { opts.ownerWords = argv[i += 1]; if (opts.ownerWords === undefined) throw new UsageError('--owner-words needs a value'); }
    else if (arg === '--verify') opts.verify = true;
    else if (arg === 'build-phrases' || arg === 'approve' || arg === 'approvals') opts.command = arg;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg.startsWith('--')) throw new UsageError(`unknown argument ${arg}`);
    else opts.paths.push(arg);
  }
  if (!opts.mode && !opts.writeBaseline && opts.command === null) opts.mode = opts.paths.length ? 'paths' : 'tree';
  opts.root = path.resolve(opts.root || repoRoot());
  return opts;
}

/** `families.<id>` states, with the private family's own missing-file contract (unmeasured + exit 2
 * only when `memda.realLifeTermsRequired` is true; otherwise a warning and `skipped`). In `--tree`
 * (`privateInfo.report`) a measured private family is REPORT-ONLY: `{state:'measured',
 * mode:'report', existing:N}`, never a row and never a hit on the exit code. */
function familyStates(resources, applicable, privateInfo = {}) {
  const families = {};
  for (const family of familyRegistry) {
    if (family.id === 'private') {
      if (!resources.status.private) {
        families.private = resources.privateRequired
          ? { state: 'unmeasured', reason: resources.reasons.private }
          : { state: 'skipped' };
      } else if (!applicable.has('private')) families.private = { state: 'skipped' };
      else if (privateInfo.report) families.private = { state: 'measured', mode: 'report', existing: privateInfo.existing || 0 };
      else families.private = { state: 'measured' };
      continue;
    }
    if (!resources.status[family.id]) families[family.id] = { state: 'unmeasured', reason: resources.reasons[family.id] };
    else if (!applicable.has(family.id)) families[family.id] = { state: 'skipped' };
    else families[family.id] = { state: 'measured' };
  }
  return families;
}

function rowOf(f) {
  return `${f.path}:${f.line} real-life ${f.family} col ${f.col}${f.tier === 'rank' ? ' [rank]' : ''}`;
}

function keyOf(entry) {
  return `${entry.path}\u0000${entry.family}`;
}

async function run(argv, io = { write: (t) => process.stdout.write(t), error: (t) => process.stderr.write(t) }, deps = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    io.error(`[real-life] ${error.message}\n${USAGE}`);
    return 2;
  }
  if (opts.help) { io.write(USAGE); return 0; }
  if (opts.command === 'build-phrases') return runBuildPhrases(opts, io);
  if (opts.command === 'approve') return runApprove(opts, io, deps);
  if (opts.command === 'approvals') return runApprovalsVerify(opts, io, deps);

  let files;
  let read;
  let addedLines = null;
  try {
    if (opts.writeBaseline) { files = treePaths(opts.root, null); read = (rel) => readDisk(opts.root, rel); }
    else if (opts.mode === 'staged') {
      files = stagedPaths(opts.root);
      read = (rel) => contentAt(opts.root, `:${rel}`);
      addedLines = stagedAddedLines(opts.root);
    } else if (opts.mode === 'paths') { files = opts.paths.slice(); read = (rel) => readDisk(opts.root, rel); }
    else {
      files = treePaths(opts.root, opts.rev);
      read = opts.rev ? (rel) => contentAt(opts.root, `${opts.rev}:${rel}`) : (rel) => readDisk(opts.root, rel);
    }
  } catch (error) {
    io.error(`[real-life] could not judge: ${error.message}\n`);
    return 2;
  }

  let resources;
  let analysis;
  let baseline;
  try {
    resources = loadResources(opts, opts.root);
    analysis = analyze(files, read, resources, { addedLines });
    baseline = loadBaseline(opts.root);
  } catch (error) {
    io.error(`[real-life] could not judge: ${error.message}\n`);
    return 2;
  }

  // Unmeasured GENERIC families (people/place/...) are exit 2. The private family has its own
  // contract (missing file is exit 2 only when `memda.realLifeTermsRequired` is true), so it is
  // excluded here and handled by `privateUnmeasured` / `families.private` below.
  const unmeasured = familyRegistry.filter((f) => f.id !== 'private' && !resources.status[f.id]).map((f) => f.id);
  // The private family is REPORT-ONLY in `--tree`: a tree carries the owner's pre-existing
  // private hits on every line, so a row would reveal which lines carry them (in CI logs too). Its count
  // is reported (one summary line and `families.private`), and it never joins the row list, the
  // baseline or the exit code. `--staged`/`--paths` keep zero tolerance on the judged lines.
  const privateReportMode = opts.mode === 'tree';
  const privateExisting = analysis.findings.filter((f) => f.family === 'private').length;
  const families = familyStates(resources, analysis.applicable, { report: privateReportMode, existing: privateExisting });
  const privateUnmeasured = !resources.status.private && resources.privateRequired;
  const unmeasuredAll = [...unmeasured, ...(privateUnmeasured ? ['private'] : [])];

  if (opts.writeBaseline) {
    if (unmeasuredAll.length) {
      io.error(`[real-life] --write-baseline refuses: unmeasured famil${unmeasuredAll.length === 1 ? 'y' : 'ies'} ${unmeasuredAll.join(', ')}\n`);
      return 2;
    }
    if (baseline) {
      const cmp = compareBaseline(analysis.countsByFile, baseline);
      if (cmp.over.length || cmp.newFiles.length) {
        io.error('[real-life] --write-baseline refuses to grow the baseline (shrink-only):\n');
        for (const e of [...cmp.over, ...cmp.newFiles]) io.error(`  ${e.path} ${e.family}: baseline ${e.baseline ?? 0} -> ${e.count}\n`);
        return 1;
      }
    }
    const file = writeBaseline(opts.root, analysis.countsByFile);
    io.write(`[real-life] wrote baseline: ${Object.keys(analysis.countsByFile).length} file(s) to ${path.relative(opts.root, file)}\n`);
    return 0;
  }

  const cmp = compareBaseline(analysis.countsByFile, baseline);
  const overSet = new Set([...cmp.over, ...cmp.newFiles].map(keyOf));
  const rankFindings = analysis.findings.filter((f) => f.tier === 'rank');
  // The private family is zero-tolerance on the judged lines, with no baseline -- except in `--tree`,
  // where it is report-only (above) and so never becomes a row.
  const blockNew = analysis.findings.filter((f) => f.tier === 'block' && (
    f.family === 'private' ? !privateReportMode : overSet.has(keyOf(f))
  ));
  const rows = [...blockNew, ...rankFindings].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : (a.line - b.line) || (a.col - b.col)));

  let approvals;
  try {
    approvals = await loadApprovalsState(opts, deps);
  } catch (error) {
    io.error(`[real-life] could not judge approvals: ${error.message}\n`);
    return 2;
  }
  const kept = applyApprovals(rows, approvals, { root: opts.root });
  const blocking = kept.filter((f) => f.tier === 'block' && !f.approved);
  const approvedCount = kept.filter((f) => f.approved).length;

  const verdict = unmeasuredAll.length ? 'unmeasured' : (blocking.length ? 'findings' : 'clean');
  const report = {
    schema: SCHEMA,
    verdict,
    counts: { files: analysis.files.length, findings: blocking.length, rank: rankFindings.length, approved: approvedCount },
    findings: kept.map((f) => ({
      path: f.path, line: f.line, col: f.col, family: f.family, tier: f.tier,
      ...(f.approved ? { approved: true } : {}),
    })),
    families,
    baseline: { over: cmp.over, tighten: cmp.tighten, newFiles: cmp.newFiles },
  };

  // In `--json` mode stdout must be exactly one JSON document, so every human line -- rows, ratchet
  // warnings, the private summary -- goes to stderr; only the JSON report is written to stdout.
  const human = opts.json ? io.error : io.write;
  for (const f of kept) if (!f.approved) human(`${rowOf(f)}\n`);
  for (const e of cmp.tighten) human(`warning: ${e.path} real-life ${e.family} can tighten (${e.count} < ${e.baseline})\n`);
  // The private family's one warning line (missing file, not required) or one error line (required).
  if (privateUnmeasured) io.error(`real-life: private family unmeasured (${resources.reasons.private})\n`);
  else if (!resources.status.private) human(`warning: real-life private family skipped (${resources.reasons.private})\n`);
  // `--tree` reports the private family as a COUNT only -- never a row.
  if (privateReportMode && families.private.state === 'measured') {
    human(`[real-life] private: ${privateExisting} existing hit(s) (report-only in --tree; added lines are judged at commit)\n`);
  }
  // Approval failures name the entry id, never a value: an unreachable CTM is exit 2, a refused
  // entry (not_found/mismatch/revoked) is exit 1.
  for (const id of approvals.unreachable) io.error(`[real-life] approval ${id} could not be verified (CTM unreachable)\n`);
  for (const bad of approvals.invalid) io.error(`[real-life] approval ${bad.id} is not honoured (${bad.result})\n`);

  if (opts.json) io.write(`${JSON.stringify(report)}\n`);
  else if (unmeasured.length) io.error(`[real-life] could not judge: unmeasured famil${unmeasured.length === 1 ? 'y' : 'ies'} ${unmeasured.join(', ')}\n`);
  else if (verdict === 'clean') io.write(`[real-life] clean: ${analysis.files.length} file(s), ${rankFindings.length} rank\n`);
  else if (verdict === 'findings') io.write(`[real-life] findings: ${blocking.length} new block hit(s) across ${new Set(blocking.map((f) => f.path)).size} file(s)\n`);

  if (unmeasuredAll.length || approvals.unreachable.length) return 2;
  if (blocking.length || approvals.invalid.length) return 1;
  return 0;
}

/**
 * Build the honoured-approvals state for one lint run.
 *  - Entries present at the merge base (`git merge-base HEAD <base>`, base = env REAL_LIFE_BASE_REF,
 *    else `main` if it exists, else `HEAD`) are trusted OFFLINE: no CTM call.
 *  - Every NEW/CHANGED entry is verified through the client; `'ok'` honours it, anything else is a
 *    failure (`'unreachable'` -> exit 2, the rest -> exit 1), naming the entry id.
 * @returns {Promise<{honoured: Map<string,string>, invalid: Array<{id:string,result:string}>, unreachable: string[]}>}
 */
async function loadApprovalsState(opts, deps = {}) {
  const empty = { honoured: new Map(), invalid: [], unreachable: [] };
  const current = approvalsClient.loadApprovals(opts.root).approvals;
  if (!current || current.length === 0) return empty;
  const base = approvalsBaseRef(opts.root);
  let mergeBase = null;
  if (base) {
    try {
      mergeBase = git(opts.root, ['merge-base', 'HEAD', base]).trim();
    } catch { /* expected: an unborn/absent base leaves no offline entries */ }
  }
  const offline = mergeBase ? approvalsClient.loadApprovals(opts.root, { ref: mergeBase }).approvals : [];
  const offlineKeys = new Set(offline.map(approvalsClient.entryKey));
  const honoured = new Map();
  for (const entry of offline) {
    const key = approvalKeyFor(entry.path, entry.family, entry.valueSha256);
    if (key) honoured.set(key, entry.id);
  }
  const invalid = [];
  const unreachable = [];
  const fresh = current.filter((entry) => !offlineKeys.has(approvalsClient.entryKey(entry)));
  for (const entry of fresh) {
    const result = await approvalsClient.verifyEntry(entry, { fetch: deps.fetch, ctmUrl: deps.ctmUrl, token: deps.token });
    if (result === 'ok') {
      const key = approvalKeyFor(entry.path, entry.family, entry.valueSha256);
      if (key) honoured.set(key, entry.id);
    } else if (result === 'unreachable') {
      unreachable.push(entry.id || '(no id)');
    } else {
      invalid.push({ id: entry.id || '(no id)', result });
    }
  }
  return { honoured, invalid, unreachable };
}

/** The base ref the approvals pass compares against: env REAL_LIFE_BASE_REF, else `main`, else `HEAD`. */
function approvalsBaseRef(root) {
  const fromEnv = process.env[APPROVALS_BASE_ENV];
  if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv;
  try {
    git(root, ['rev-parse', '--verify', '--quiet', 'main^{commit}']);
    return 'main';
  } catch {
    return 'HEAD'; // expected: no `main` in this repo, so the base is the current commit
  }
}

/** `approve`: mint one approval through CTM and append the returned pointer to the repo's approvals file. */
async function runApprove(opts, io, deps = {}) {
  if (typeof opts.apPath !== 'string' || opts.apPath === '') { io.error('[real-life] approve needs --path <P>\n'); return 2; }
  if (typeof opts.apFamily !== 'string' || opts.apFamily === '') { io.error('[real-life] approve needs --family <F>\n'); return 2; }
  if (typeof opts.ownerWords !== 'string' || opts.ownerWords.trim() === '') { io.error('[real-life] approve needs --owner-words "<exact words>"\n'); return 2; }
  if (opts.valueStdin === (opts.apLine !== null)) { io.error('[real-life] approve needs exactly one of --value-stdin or --line <N>\n'); return 2; }

  let value;
  if (opts.valueStdin) {
    try {
      value = fs.readFileSync(0, 'utf8').replace(/\r?\n$/, '');
    } catch {
      io.error('[real-life] approve could not read the value from stdin\n');
      return 2;
    }
  } else {
    const text = readDisk(opts.root, opts.apPath);
    if (text === null) { io.error(`[real-life] approve could not read ${opts.apPath}\n`); return 2; }
    let resources;
    try {
      resources = loadResources({}, opts.root);
    } catch (error) {
      io.error(`[real-life] approve could not judge ${opts.apPath}: ${error.message}\n`);
      return 2;
    }
    const scope = scopeOf(opts.apPath) || 'C';
    const ctx = ctxFor(opts.apPath, scope, resources, text, undefined);
    const onLine = [];
    for (const family of familyRegistry) {
      if (!family.tiers[scope] || !resources.status[family.id]) continue;
      for (const hit of family.detect(text, ctx)) if (hit.line === opts.apLine) onLine.push({ family: family.id, value: hit.value });
    }
    if (onLine.length !== 1) {
      io.error(`[real-life] approve: line ${opts.apLine} of ${opts.apPath} has ${onLine.length} finding(s); expected exactly one\n`);
      return 2;
    }
    value = onLine[0].value;
  }

  const result = await approvalsClient.requestApproval(
    { repoRoot: opts.root, path: opts.apPath, family: opts.apFamily, value, ownerWords: opts.ownerWords },
    { fetch: deps.fetch, ctmUrl: deps.ctmUrl, token: deps.token },
  );
  if (result.status === 201 || result.status === 200) {
    const id = result.body && result.body.id;
    if (!id) { io.error('[real-life] approve: CTM returned no id; nothing written\n'); return 2; }
    appendApproval(opts.root, { id, path: opts.apPath, family: opts.apFamily, valueSha256: approvalsClient.valueSha256Of(value), createdAt: new Date().toISOString() });
    io.write(`[real-life] approved ${id}\n`);
    return 0;
  }
  const code = (result.body && result.body.error) || `http_${result.status}`;
  const reason = result.body && (result.body.reason || result.body.cause);
  io.error(`[real-life] approve refused: ${code}${reason ? ` (${reason})` : ''}\n`);
  return result.status === 409 ? 1 : 2;
}

/** Append/replace one entry in `lint/real-life-approvals.json`: sorted by id, 2-space JSON, trailing newline. */
function appendApproval(root, entry) {
  const file = path.join(root, approvalsClient.APPROVALS_REL);
  const doc = approvalsClient.loadApprovals(root);
  const approvals = doc.approvals.slice();
  const index = approvals.findIndex((e) => e && e.id === entry.id);
  if (index >= 0) approvals[index] = entry; else approvals.push(entry);
  approvals.sort((a, b) => String((a && a.id) || '').localeCompare(String((b && b.id) || '')));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ version: 1, approvals }, null, 2)}\n`);
}

/** `approvals --verify`: verify every entry against CTM; exit 2 when CTM is unreachable, 1 on a refusal. */
async function runApprovalsVerify(opts, io, deps = {}) {
  if (!opts.verify) { io.error('[real-life] approvals needs --verify\n'); return 2; }
  const entries = approvalsClient.loadApprovals(opts.root).approvals;
  let unreachable = 0;
  let bad = 0;
  for (const entry of entries) {
    const result = await approvalsClient.verifyEntry(entry, { fetch: deps.fetch, ctmUrl: deps.ctmUrl, token: deps.token });
    io.write(`[real-life] approvals ${(entry && entry.id) || '(no id)'}: ${result}\n`);
    if (result === 'unreachable') unreachable += 1;
    else if (result !== 'ok') bad += 1;
  }
  if (unreachable) return 2;
  return bad ? 1 : 0;
}

if (require.main === module) {
  run(process.argv.slice(2))
    .then((code) => { process.exitCode = code; })
    .catch((error) => {
      process.stderr.write(`[real-life] could not judge: ${error instanceof Error ? error.message : error}\n`);
      process.exitCode = 2;
    });
}

module.exports = {
  scopeOf, detectGeneric, compareBaseline, loadBaseline, run, familyRegistry, applyApprovals,
  globToRe, loadResources, scanDigests, fnv1a32, MIN_REASON,
  detectPrivate, parseAddedLines, stagedAddedLines, loadApprovalsState, privateTermsPath,
  approvalKeyFor, runApprove, runApprovalsVerify, appendApproval,
};
