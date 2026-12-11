'use strict';

// packages/shared/related-sites.js
//
// A PURE, language-light engine: from the working-tree diff it lists code sites related to the
// change (other definitions of the changed function names, files sharing rare identifiers or
// strings with the changed lines, callers of rare changed names). It has no model in the loop,
// no per-repository / per-language-project / per-task branch, and never rejects: every failure
// returns {ok:false, version:2, reason, detail}.
//
// Purity: this module must not load the child_process or fs built-ins. All git access goes
// through the injected async run(args, {cwd, timeoutMs}); all file reads through the injected
// async readFile(absPath).

const path = require('path');
const { lineKinds, codePart } = require('./code-mask.js');

const MAX_GIT_CALLS = 40; // derived bound: 3 fixed + <=8 symbol greps + <=24 token greps

const CONSTANTS = Object.freeze({
  MAX_SITES: 12,
  RARE_DF_MAX: 8,
  MAX_TOKENS: 24,
  MAX_SYMBOLS: 8,
  CALLER_REFS_MAX: 20,
  GIT_TIMEOUT_MS: 5000,
  BUDGET_MS: 20000,
  MAX_UNTRACKED: 64,
  MAX_UNTRACKED_BYTES: 262144,
  MAX_STDOUT: 1048576,
});

const VERSION = 2;
const BASE = 'HEAD';

// A hit file is read once per answer and classified line-by-line. A file larger than
// 256 KiB is not classified -- the cheap comment-only-line check below is its only filter. Kept
// module-local (not in CONSTANTS) so the frozen CONSTANTS shape is unchanged.
const MAX_HIT_FILE_BYTES = 262144;

const JS_EXTS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx']);
const LANG_EXTS = new Set(['.py', '.go', '.rb', ...JS_EXTS]);
// language group -> git pathspecs, used to restrict same_name_def to the symbol's own language
const LANG_GROUP = {
  '.py': ['*.py'],
  '.go': ['*.go'],
  '.rb': ['*.rb'],
  '.js': ['*.js', '*.mjs', '*.cjs', '*.jsx', '*.ts', '*.tsx'],
};

const JS_RESERVED = new Set(['if', 'for', 'while', 'switch', 'catch', 'return']);

// Stoplist: language keywords plus the explicitly listed tokens (the trailing "self." in the
// doc is the sentence period, not part of the word).
const STOPLIST = new Set([
  'self', 'this', 'None', 'null', 'true', 'false', 'return', 'import', 'from', 'const', 'async',
  'await', 'class', 'def', 'function',
  'if', 'elif', 'else', 'for', 'while', 'switch', 'case', 'default', 'break', 'continue', 'pass',
  'raise', 'try', 'except', 'finally', 'with', 'as', 'lambda', 'yield', 'global', 'nonlocal',
  'assert', 'del', 'in', 'is', 'not', 'and', 'or', 'new', 'var', 'let', 'typeof', 'instanceof',
  'do', 'throw', 'void', 'delete', 'export', 'extends', 'super', 'static', 'get', 'set', 'public',
  'private', 'protected', 'readonly', 'enum', 'namespace', 'declare', 'abstract', 'implements',
  'interface', 'package', 'struct', 'map', 'chan', 'defer', 'go', 'range', 'nil', 'type', 'func',
  'print', 'echo', 'then', 'begin', 'end', 'undefined', 'NaN', 'Infinity',
]);

// ---- test-path rule ----------------------------------------------------------------

const TEST_DIR_RE = /(^|\/)(tests?|testing|spec|__tests__)\//;
const TEST_BASENAME_RE = /^test_.*\.py$|_test\.(py|go)$|\.(test|spec)\.[cm]?[jt]sx?$/;

function normalizePath(p) {
  return String(p).replace(/\\/g, '/');
}

/** @returns {boolean} whether a repo-relative path is a test path. */
function isTestPath(p) {
  if (typeof p !== 'string' || p === '') return false;
  const norm = normalizePath(p);
  if (TEST_DIR_RE.test(norm)) return true;
  const base = norm.slice(norm.lastIndexOf('/') + 1);
  return TEST_BASENAME_RE.test(base);
}

// ---- comment masking ----------------------------------------------------------

const HASH_COMMENT_RE = /^\s*#/;
const SLASH_COMMENT_RE = /^\s*(\/\/|\/\*)/;
const RUBY_POD_RE = /^\s*=begin\b/;

/**
 * The cheap pre-read check: is this line CERTAINLY a comment-only line? A true answer
 * avoids the file read entirely; a false answer is always re-checked against the file, so this must
 * never produce a false positive. `#` is a comment only in Python/Ruby, where it is never code.
 * @returns {boolean}
 */
function commentOnly(line, ext) {
  const s = typeof line === 'string' ? line : '';
  const e = jsLangKey(ext);
  if (e === '.py' || e === '.rb') return HASH_COMMENT_RE.test(s) || RUBY_POD_RE.test(s);
  if (e === '.js' || e === '.go') return SLASH_COMMENT_RE.test(s);
  return false;
}

/**
 * The token-bearing text of a hunk: only the `codePart` of lines classified 'code'. Classified
 * against the whole `text` when available (so a hunk that starts inside a docstring/block comment
 * is judged by its context); otherwise each hunk line is classified on its own.
 * @param {number} startLine 1-based line number of hunkLines[0] within `text`
 * @param {string[]} hunkLines the added (post-image) or removed (pre-image) lines
 * @param {string|null} text the whole file text, or null when unreadable
 * @param {string} ext the file extension
 * @returns {string[]}
 */
function maskedSourceLines(startLine, hunkLines, text, ext) {
  if (typeof text !== 'string') return maskedHunkLines(hunkLines, ext);
  const out = [];
  const lines = splitLines(text);
  const kinds = lineKinds(text, ext);
  for (let i = 0; i < hunkLines.length; i += 1) {
    const ln = startLine + i;
    if (kinds[ln - 1] === 'code') out.push(codePart(lines[ln - 1] || '', ext));
  }
  return out;
}

/**
 * Classify hunk lines with hunk-local context. The joined hunk is lexed as one fragment, so a
 * removed block that opens and closes a docstring/comment inside the hunk is masked without a
 * pre-image read -- which would cost a counted `git show`.
 * @returns {string[]}
 */
function maskedHunkLines(hunkLines, ext) {
  const kinds = lineKinds(hunkLines.join('\n'), ext);
  const out = [];
  for (let i = 0; i < hunkLines.length; i += 1) {
    if (kinds[i] === 'code') out.push(codePart(hunkLines[i], ext));
  }
  return out;
}

// ---- diff parsing -------------------------------------------------------------------------

function splitLines(text) {
  if (typeof text !== 'string' || text === '') return [];
  const lines = text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function parseHunkHeader(line) {
  const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
  if (!m) return null;
  return {
    oldStart: Number(m[1]),
    oldLines: m[2] === undefined ? 1 : Number(m[2]),
    newStart: Number(m[3]),
    newLines: m[4] === undefined ? 1 : Number(m[4]),
  };
}

/**
 * Parse a unified diff with -U0 hunks.
 * @param {string} text
 * @returns {Array<{path:string, oldStart:number, oldLines:number, newStart:number, newLines:number,
 *   removed:string[], added:string[]}>} one entry per hunk, in diff order.
 */
function parseUnifiedDiff(text) {
  const hunks = [];
  if (typeof text !== 'string' || text === '') return hunks;
  const lines = text.split('\n');
  let oldPath = null;
  let newPath = null;
  let current = null;
  const flush = () => { if (current) hunks.push(current); current = null; };
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      flush();
      oldPath = null;
      newPath = null;
      continue;
    }
    if (line.startsWith('--- ')) {
      const p = line.slice(4).trim();
      oldPath = p === '/dev/null' ? null : p.replace(/^[ab]\//, '');
      continue;
    }
    if (line.startsWith('+++ ')) {
      const p = line.slice(4).trim();
      newPath = p === '/dev/null' ? null : p.replace(/^[ab]\//, '');
      continue;
    }
    if (line.startsWith('@@')) {
      flush();
      const h = parseHunkHeader(line);
      if (!h) continue;
      const file = newPath || oldPath;
      if (!file) continue;
      current = {
        path: file,
        oldStart: h.oldStart,
        oldLines: h.oldLines,
        newStart: h.newStart,
        newLines: h.newLines,
        removed: [],
        added: [],
      };
      continue;
    }
    if (!current) continue;
    if (line.startsWith('+')) current.added.push(line.slice(1));
    else if (line.startsWith('-')) current.removed.push(line.slice(1));
    // '\ No newline at end of file' and blank context lines are ignored (there is no context at -U0)
  }
  flush();
  return hunks;
}

// ---- symbols ------------------------------------------------------------------------------

function jsLangKey(ext) {
  return JS_EXTS.has(ext) ? '.js' : ext;
}

/** @returns {string|null} the symbol name defined on a single line, or null. */
function defName(line, ext) {
  if (typeof line !== 'string') return null;
  const e = jsLangKey(ext);
  if (e === '.py') {
    let m = /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/.exec(line);
    if (m) return m[1];
    m = /^\s*class\s+([A-Za-z_]\w*)/.exec(line);
    if (m) return m[1];
    return null;
  }
  if (e === '.js') {
    let m = /\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)/.exec(line);
    if (m) return m[1];
    m = /^\s*(?:static\s+|async\s+|get\s+|set\s+)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/.exec(line);
    if (m && !JS_RESERVED.has(m[1])) return m[1];
    m = /\b([A-Za-z_$][\w$]*)\s*[:=]\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>)/.exec(line);
    if (m) return m[1];
    m = /^\s*class\s+([A-Za-z_$][\w$]*)/.exec(line);
    if (m) return m[1];
    return null;
  }
  if (e === '.go') {
    const m = /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/.exec(line);
    return m ? m[1] : null;
  }
  if (e === '.rb') {
    let m = /^\s*def\s+(?:self\.)?([A-Za-z_]\w*[?!]?)/.exec(line);
    if (m) return m[1];
    m = /^\s*class\s+([A-Z]\w*)/.exec(line);
    if (m) return m[1];
    return null;
  }
  return null;
}

function indentOf(line) {
  const m = /^[ \t]*/.exec(line || '');
  return (m ? m[0] : '').replace(/\t/g, '    ').length;
}

/**
 * The nearest definition at or above lineNo (1-based) that encloses it, with its 1-based line.
 * Python: nearest def/class above whose indentation is less than the line's.
 * JS/Go/Ruby: the nearest definition line above, within 200 lines.
 * Internal: used to record origin positions so a change never lists its own definition.
 * @returns {{name: string, line: number}|null}
 */
function enclosingDefinition(lines, lineNo, ext) {
  if (!Array.isArray(lines) || !Number.isInteger(lineNo) || lineNo < 1) return null;
  const e = jsLangKey(ext);
  if (e === '.py') {
    const targetIndent = indentOf(lines[lineNo - 1] || '');
    for (let i = lineNo - 2; i >= 0; i--) {
      const name = defName(lines[i], e);
      if (name && indentOf(lines[i]) < targetIndent) return { name, line: i + 1 };
    }
    return null;
  }
  if (!LANG_EXTS.has(ext)) return null;
  const from = Math.max(0, lineNo - 1 - 200);
  for (let i = lineNo - 2; i >= from; i--) {
    const name = defName(lines[i], ext);
    if (name) return { name, line: i + 1 };
  }
  return null;
}

/**
 * The nearest enclosing definition name at or above lineNo (1-based) — the public helper.
 * @returns {string|null}
 */
function enclosingSymbol(lines, lineNo, ext) {
  const d = enclosingDefinition(lines, lineNo, ext);
  return d ? d.name : null;
}

// ---- tokens -------------------------------------------------------------------------------

const TOKEN_RE = /'[^'\n]{4,80}'|"[^"\n]{4,80}"|[A-Za-z_][A-Za-z0-9_]{3,}/g;

function unquote(tok) {
  const c = tok[0];
  if ((c === "'" || c === '"') && tok[tok.length - 1] === c) return tok.slice(1, -1);
  return tok;
}

/**
 * Distinctive identifiers and string literals from a list of lines, in order of first appearance,
 * stoplist and pure numbers removed, deduped, capped at MAX_TOKENS.
 * String literals are returned as their inner content (the quotes are not part of the token) so
 * that git grep -F -w can match them.
 * @returns {string[]}
 */
function distinctiveTokens(lineList) {
  const out = [];
  const seen = new Set();
  if (!Array.isArray(lineList)) return out;
  for (const line of lineList) {
    if (typeof line !== 'string') continue;
    TOKEN_RE.lastIndex = 0;
    let m;
    while ((m = TOKEN_RE.exec(line)) !== null) {
      const raw = m[0];
      const tok = unquote(raw);
      if (tok.length < 4) continue;
      if (STOPLIST.has(tok)) continue;
      if (/^[0-9]+$/.test(tok)) continue;
      if (seen.has(tok)) continue;
      seen.add(tok);
      out.push(tok);
      if (out.length >= CONSTANTS.MAX_TOKENS) return out;
    }
  }
  return out;
}

// ---- git call plumbing --------------------------------------------------------------------

function err(kind, detail) {
  const e = new Error(detail || kind);
  e.__kind = kind;
  e.detail = detail || kind;
  return e;
}

/**
 * The git subcommand of an argument list, skipping the leading global options (`-c key=val`, `-C dir`).
 * Used to tell a per-token / per-symbol SEARCH (`grep`) from a call whose FULL output the engine needs
 * (diff / ls-files / rev-parse / show).
 * @param {string[]} args
 * @returns {string|null}
 */
function gitSubcommand(args) {
  if (!Array.isArray(args)) return null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-c' || a === '-C') { i += 1; continue; }
    if (typeof a === 'string' && a.startsWith('-')) continue;
    return a;
  }
  return null;
}

function makeGit(ctx) {
  return async function git(args, optional) {
    if (optional && ctx.calls >= MAX_GIT_CALLS) return null;
    if (ctx.now() - ctx.start > ctx.budgetMs) throw err('budget', 'budget exceeded');
    ctx.calls += 1;
    let res;
    try {
      // The per-call timeout belongs to the injected runner: we hand it
      // GIT_TIMEOUT_MS and it enforces it (e.g. execFile's `timeout` option).
      // The engine owns only the wall-clock budget, checked before and after
      // each call -- it never creates a timer of its own.
      res = await ctx.run(args, { cwd: ctx.cwd, timeoutMs: CONSTANTS.GIT_TIMEOUT_MS });
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      if (ctx.now() - ctx.start > ctx.budgetMs) throw err('budget', msg);
      throw err('git', msg);
    }
    // An output overflow (`{overflow:true}`, produced by the runner when a child prints
    // more than maxBuffer) is "too many matches", not a failure. A per-token / per-symbol SEARCH
    // (`git grep`) can never contribute a candidate past RARE_DF_MAX/CALLER_REFS_MAX, so the callers
    // skip it and continue. A call whose FULL output the engine needs cannot be interpreted from a
    // truncated buffer, so it fails the run with the existing `budget_exceeded` reason.
    if (res && res.overflow === true && gitSubcommand(args) !== 'grep') {
      throw err('budget', `git ${args.join(' ')} overflowed the output buffer`);
    }
    return res;
  };
}

function parseGrepLine(line) {
  const m = /^(.*?):(\d+):([\s\S]*)$/.exec(line);
  if (!m) return null;
  return { path: m[1], line: Number(m[2]), content: m[3] };
}

/**
 * One whole-repo `git grep -n -I -F -w -e <word>`, classified for the symbol search and the
 * token search (both run the identical call and share its result contract).
 * @returns {Promise<{stop:true}|{skip:true}|{lines:string[]}>} `stop` = the 40-call cap was reached
 *   (the caller stops its loop); `skip` = the output overflowed `maxBuffer` (far too many matches to
 *   be a candidate, so the caller skips this word and continues); else the parsed match lines.
 * @throws {Error} with `__kind === 'git'` on any other exit code.
 */
async function grepWord(git, word) {
  const r = await git(['-c', 'core.quotepath=off', 'grep', '-n', '-I', '-F', '-w', '-e', word], true);
  if (r === null) return { stop: true }; // call cap reached
  if (r.overflow === true) return { skip: true }; // too many matches to be a candidate
  if (r.code === 1) return { lines: [] }; // no match
  if (r.code === 0) return { lines: splitLines(clampStdout(r.stdout)) };
  throw err('git', `git grep exit ${r.code}`);
}

// ---- change collection ---------------------------------------------------------

/**
 * The token-bearing lines of the change: the codePart of every added line (against the post-image)
 * and removed line of a non-test file, plus the code lines of untracked files. Comments and
 * docstrings never contribute a token.
 *
 * `peekPreText` only LOOKS UP the pre-image cache `collectSymbols` already warmed for a
 * pure-removal hunk; it never fetches, so a multi-file diff spends no `git show` here. Removed lines
 * without a cached pre-image are classified with hunk-local context.
 * @param {(rel:string)=>string|null} peekPreText
 * @returns {Promise<string[]>}
 */
async function collectTokenSource(hunks, untracked, getPostText, peekPreText) {
  const out = [];
  for (const h of hunks) {
    if (isTestPath(h.path)) continue;
    const ext = path.extname(h.path).toLowerCase();
    if (h.added.length > 0) out.push(...maskedSourceLines(h.newStart, h.added, await getPostText(h.path), ext));
    if (h.removed.length > 0) out.push(...maskedSourceLines(h.oldStart, h.removed, peekPreText(h.path), ext));
  }
  for (const u of untracked) {
    if (isTestPath(u.path)) continue;
    out.push(...maskedSourceLines(1, u.lines, u.text, path.extname(u.path).toLowerCase()));
  }
  return out;
}

/**
 * The changed symbols and their ORIGIN definition positions: the definition line the
 * change already touches, so the change is never listed as related to its own definition.
 * @returns {Promise<{symbolOrder:string[], symbolGroup:Map, originPositions:Set, addedLines:Map}>}
 *   `addedLines` maps a path to the set of post-image line numbers the change added.
 */
async function collectSymbols(hunks, untracked, getPostText, getPreText) {
  const symbolOrder = [];
  const symbolGroup = new Map(); // name -> language key ('.py'|'.js'|'.go'|'.rb')
  const originPositions = new Set(); // `${path}:${line}`
  const addedLines = new Map(); // path -> Set(line)
  const markAdded = (p, n) => {
    if (!addedLines.has(p)) addedLines.set(p, new Set());
    addedLines.get(p).add(n);
  };
  const addSymbol = (name, ext) => {
    if (!name || name.length < 1) return;
    if (!symbolGroup.has(name)) {
      symbolGroup.set(name, jsLangKey(ext));
      symbolOrder.push(name);
    }
  };
  const markOrigin = (p, line) => { if (Number.isInteger(line) && line >= 1) originPositions.add(`${p}:${line}`); };

  for (const h of hunks) {
    for (let i = 0; i < h.added.length; i++) markAdded(h.path, h.newStart + i);
    if (isTestPath(h.path)) continue;
    const ext = path.extname(h.path).toLowerCase();
    for (let i = 0; i < h.added.length; i++) {
      const n = defName(h.added[i], ext);
      if (n) { addSymbol(n, ext); markOrigin(h.path, h.newStart + i); }
    }
    for (let i = 0; i < h.removed.length; i++) {
      const n = defName(h.removed[i], ext);
      if (n) { addSymbol(n, ext); markOrigin(h.path, h.oldStart + i); }
    }
    if (h.added.length === 0 && h.removed.length === 0) continue;
    if (h.newLines > 0 || h.added.length > 0) {
      const t = await getPostText(h.path);
      if (t) {
        const d = enclosingDefinition(splitLines(t), h.newStart, ext);
        if (d) { addSymbol(d.name, ext); markOrigin(h.path, d.line); }
      }
    } else {
      const t = await getPreText(h.path);
      if (t) {
        const d = enclosingDefinition(splitLines(t), h.oldStart, ext);
        if (d) { addSymbol(d.name, ext); markOrigin(h.path, d.line); }
      }
    }
  }
  for (const u of untracked) {
    if (isTestPath(u.path)) continue;
    const ext = path.extname(u.path).toLowerCase();
    for (let i = 0; i < u.lines.length; i++) {
      const n = defName(u.lines[i], ext);
      if (n) { addSymbol(n, ext); markOrigin(u.path, i + 1); }
    }
  }
  return { symbolOrder, symbolGroup, originPositions, addedLines };
}

/**
 * Steps 4-6: one whole-repo word grep per changed symbol
 * (same_name_def + caller) and per distinctive token (shared_token). Returns the raw contributions
 * and the drop counts.
 * @returns {Promise<{contributions:Array, dropped:{non_code:number,prose:number,common_name:number}}>}
 */
async function collectContributions(deps) {
  const { git, symbols, symbolGroup, addedLines, originPositions, changedFileSet, tokenSource } = deps;
  const contributions = []; // {path, line, relation, via, score}
  const push = (path_, line, relation, via, score) => {
    contributions.push({ path: path_, line, relation, via, score });
  };

  // What the precision rules dropped.
  const dropped = { non_code: 0, prose: 0, common_name: 0 };
  const nonCodeFiles = new Set(); // Candidates with an extension outside LANG_EXTS
  const proseFiles = new Set(); // Files whose hit lines were all comment/doc
  const codeFiles = new Set(); // files with at least one code hit line
  const hitKindsCache = new Map(); // rel -> string[]|null (null: unreadable or over the size cap)
  const hitKindsFor = async (rel, ext) => {
    if (hitKindsCache.has(rel)) return hitKindsCache.get(rel);
    const text = await deps.readText(rel);
    const kinds = typeof text === 'string' && Buffer.byteLength(text, 'utf8') <= MAX_HIT_FILE_BYTES
      ? lineKinds(text, ext)
      : null;
    hitKindsCache.set(rel, kinds);
    return kinds;
  };
  // Does one raw grep hit count as code? The cheap comment-only-line check answers
  // certain comment lines without a read; everything else is classified from the file once (cached).
  // A file over MAX_HIT_FILE_BYTES (or unreadable) falls back to the regex answer.
  const hitVerdict = async (g, lext) => {
    if (isTestPath(g.path)) return LANG_EXTS.has(lext); // tests are never dropped candidates
    if (!LANG_EXTS.has(lext)) { nonCodeFiles.add(g.path); return false; } // extension filter
    if (commentOnly(g.content, lext)) { proseFiles.add(g.path); return false; }
    const kinds = await hitKindsFor(g.path, lext);
    if (kinds && kinds[g.line - 1] !== 'code') { proseFiles.add(g.path); return false; }
    codeFiles.add(g.path);
    return true;
  };

  for (const name of symbols) {
    const ext = symbolGroup.get(name);
    const group = LANG_GROUP[ext] || null;
    const hit = await grepWord(git, name);
    if (hit.stop) break; // call cap reached
    if (hit.skip) continue; // too many matches to be a candidate: skip this symbol
    const refCount = hit.lines.length;
    // A name defined in more than RARE_DF_MAX non-test files is too common to be a sibling;
    // it emits no same_name_def (caller is unchanged) and lands in dropped.common_name.
    const nameFiles = new Set();
    for (const raw of hit.lines) {
      const g = parseGrepLine(raw);
      if (!g || isTestPath(g.path)) continue;
      nameFiles.add(g.path);
    }
    const commonName = nameFiles.size > CONSTANTS.RARE_DF_MAX;
    if (commonName) dropped.common_name += 1;
    for (const raw of hit.lines) {
      const g = parseGrepLine(raw);
      if (!g) continue;
      if (isTestPath(g.path)) continue;
      if (addedLines.has(g.path) && addedLines.get(g.path).has(g.line)) continue;
      if (originPositions.has(`${g.path}:${g.line}`)) continue; // never list our own origin def
      const lext = path.extname(g.path).toLowerCase();
      // same_name_def: restricted to the symbol's own language group
      if (!commonName && group && group.includes(langPathspec(lext)) &&
          defName(g.content, lext) === name) {
        push(g.path, g.line, 'same_name_def', name, 3.0);
      }
      // caller: whole repo, call sites (a definition line is not a caller)
      if (refCount <= CONSTANTS.CALLER_REFS_MAX && isCallSite(g.content, name) &&
          defName(g.content, lext) !== name && await hitVerdict(g, lext)) {
        push(g.path, g.line, 'caller', name, 1.0);
      }
    }
  }

  const tokens = distinctiveTokens(tokenSource);
  const fileAgg = new Map(); // path -> {line, weight, score}
  for (const tok of tokens) {
    const hit = await grepWord(git, tok);
    if (hit.stop) break; // call cap reached
    if (hit.skip) continue; // too many matches to be a rare twin: skip this token

    // The no-read pass. The extension filter plus the cheap comment-only regex decide
    // every hit line with NO file read, so a token that is too common (or too rare) is skipped
    // before a single read. `rawFiles` is the distinct-file count the earlier engine used as df
    // (every hit file, any extension, tests included); the drop counts are gated on it so a
    // token the old engine would never have used contributes nothing to `dropped`.
    const rawFiles = new Set();
    const survivors = new Map(); // path -> number[] (surviving hit lines, in grep order)
    const tokNonCode = new Set(); // this token's non-test extension-filter drops
    const tokProse = new Set(); // this token's non-test comment-only files
    for (const raw of hit.lines) {
      const g = parseGrepLine(raw);
      if (!g) continue;
      rawFiles.add(g.path);
      const lext = path.extname(g.path).toLowerCase();
      const test = isTestPath(g.path);
      if (!LANG_EXTS.has(lext)) { if (!test) tokNonCode.add(g.path); continue; } // extension filter
      // a test file is never a dropped candidate and never prose (df counted it before)
      if (!test && commentOnly(g.content, lext)) { tokProse.add(g.path); continue; }
      let arr = survivors.get(g.path);
      if (!arr) { arr = []; survivors.set(g.path, arr); }
      arr.push(g.line);
    }
    // A token the earlier engine would have used (raw df in [2, RARE_DF_MAX]) counts its
    // no-read drops here, before the survivors skip below can bypass them.
    const oldWouldUse = rawFiles.size >= 2 && rawFiles.size <= CONSTANTS.RARE_DF_MAX;
    if (oldWouldUse) {
      for (const f of tokNonCode) nonCodeFiles.add(f);
      for (const f of tokProse) proseFiles.add(f);
    }
    if (survivors.size < 2 || survivors.size > CONSTANTS.RARE_DF_MAX) continue; // zero reads

    // Only a rare-enough token reaches the read pass, which reads at most RARE_DF_MAX files.
    const firstByPath = new Map(); // path -> its first code hit line
    const tokProseCode = new Set(); // this token's surviving files whose lines were all non-code
    for (const [p, lines] of survivors) {
      // a test file counts as a code hit with no read, exactly as hitVerdict did before
      const isTest = isTestPath(p);
      const kinds = isTest ? null : await hitKindsFor(p, path.extname(p).toLowerCase());
      let codeLine = null;
      for (const ln of lines) {
        if (!kinds || kinds[ln - 1] === 'code') { codeLine = ln; break; }
      }
      if (codeLine === null) { if (!isTest) tokProseCode.add(p); continue; }
      codeFiles.add(p);
      firstByPath.set(p, codeLine);
    }

    // Only a token the earlier engine would have used (2 <= df <= RARE_DF_MAX) contributes to
    // the drop counts -- a skipped token's files were not "removed by the rules". non_code/prose are
    // distinct-file counts; prose is later reduced by codeFiles.
    if (oldWouldUse) for (const f of tokProseCode) proseFiles.add(f);
    const df = firstByPath.size; // Df counts files with a code hit
    if (df < 2 || df > CONSTANTS.RARE_DF_MAX) continue;
    const weight = 1 / df;
    for (const [f, line] of firstByPath) {
      if (isTestPath(f)) continue;
      if (changedFileSet.has(f)) continue;
      let agg = fileAgg.get(f);
      if (!agg) { agg = { line, weight: 0, score: 0, via: tok }; fileAgg.set(f, agg); }
      agg.score += 2.0 * weight;
      if (weight > agg.weight) { agg.weight = weight; agg.line = line; agg.via = tok; }
    }
  }
  for (const [f, agg] of fileAgg) {
    push(f, agg.line, 'shared_token', agg.via, agg.score);
  }

  dropped.non_code = nonCodeFiles.size;
  dropped.prose = [...proseFiles].filter((f) => !codeFiles.has(f)).length;
  return { contributions, dropped };
}

// ---- main ---------------------------------------------------------------------------------

function fail(reason, detail) {
  return { ok: false, version: VERSION, reason, detail: String(detail || reason).slice(0, 500) };
}

async function computeInner(opts, ctx) {
  const git = makeGit(ctx);

  // 1. is this a git worktree?
  let res;
  try {
    res = await git(['rev-parse', '--is-inside-work-tree']);
  } catch (e) {
    if (e.__kind === 'budget') throw e;
    return fail('not_git', 'rev-parse failed');
  }
  if (!res || res.code !== 0) return fail('not_git', 'not a git work tree');

  // 2a. tracked diff
  res = await git(['-c', 'core.quotepath=off', 'diff', '--no-ext-diff', '--no-color',
    '--no-textconv', '-U0', BASE]);
  if (!res || res.code !== 0) return fail('git_failed', 'git diff failed');
  const hunks = parseUnifiedDiff(clampStdout(res.stdout));

  // 2b. untracked files
  res = await git(['ls-files', '--others', '--exclude-standard', '-z']);
  if (!res || res.code !== 0) return fail('git_failed', 'git ls-files failed');
  // Every working-tree read goes through this one cache, so a path is read at most once per answer
  // (whichever side -- changed file, untracked file or hit file -- asks first).
  const readCache = new Map(); // rel -> string|null
  const readText = async (rel) => {
    if (readCache.has(rel)) return readCache.get(rel);
    let t = null;
    try { t = await ctx.readFile(path.join(ctx.cwd, rel)); } catch (e) { t = null; }
    if (typeof t !== 'string') t = null;
    readCache.set(rel, t);
    return t;
  };
  const getPostText = readText;
  const preTextCache = new Map();
  const getPreText = async (rel) => {
    if (preTextCache.has(rel)) return preTextCache.get(rel);
    const r = await git(['show', `${BASE}:${rel}`], true);
    const t = r && r.code === 0 ? clampStdout(r.stdout) : null;
    preTextCache.set(rel, t);
    return t;
  };
  // A pure lookup into the pre-image cache -- collectTokenSource must never trigger a new
  // `git show` (a counted git call). It reuses only what collectSymbols already fetched.
  const peekPreText = (rel) => (preTextCache.has(rel) ? preTextCache.get(rel) : null);

  const untracked = [];
  const rawUntracked = clampStdout(res.stdout).split('\0').filter(Boolean);
  for (const rel of rawUntracked) {
    if (untracked.length >= CONSTANTS.MAX_UNTRACKED) break;
    const text = await readText(rel);
    if (typeof text !== 'string') continue; // unreadable untracked file: not part of the change
    if (Buffer.byteLength(text, 'utf8') > CONSTANTS.MAX_UNTRACKED_BYTES) continue;
    if (text.includes('\0')) continue;
    untracked.push({ path: rel, lines: splitLines(text), text });
  }

  const changedFileSet = new Set();
  for (const h of hunks) changedFileSet.add(h.path);
  for (const u of untracked) changedFileSet.add(u.path);
  if (hunks.length === 0 && untracked.length === 0) return fail('no_changes', 'no working-tree changes');
  const changed_files = [...changedFileSet].sort();

  // 3. changed symbols + the post-image added-line set; the tokens come from the codePart of
  //    code lines only, classified against the full post-/pre-image.
  const { symbolOrder, symbolGroup, originPositions, addedLines } =
    await collectSymbols(hunks, untracked, getPostText, getPreText);
  const tokenSource = await collectTokenSource(hunks, untracked, getPostText, peekPreText);

  const changed_symbols = [...symbolOrder];
  const symbols = symbolOrder
    .filter((n) => n.length >= 4)
    .sort((a, b) => b.length - a.length) // stable: ties keep discovery order
    .slice(0, CONSTANTS.MAX_SYMBOLS);

  // 4 + 5 + 6. same_name_def, caller and shared_token; the return also carries the drop counts.
  const { contributions, dropped } = await collectContributions({
    git, symbols, symbolGroup, addedLines, originPositions, changedFileSet, tokenSource, readText,
  });

  const sites = mergeSites(contributions);
  const truncated = sites.length > ctx.maxSites;
  return {
    ok: true,
    version: VERSION,
    base: BASE,
    changed_files,
    changed_symbols,
    sites: sites.slice(0, ctx.maxSites),
    truncated,
    dropped,
    elapsed_ms: ctx.now() - ctx.start,
  };
}

function langPathspec(ext) {
  return `*${ext}`;
}

function isCallSite(content, name) {
  const idx = content.indexOf(`${name}(`);
  if (idx < 0) return false;
  if (idx === 0) return true;
  return !/[A-Za-z0-9_$]/.test(content[idx - 1]);
}

function clampStdout(s) {
  const str = typeof s === 'string' ? s : '';
  return str.length > CONSTANTS.MAX_STDOUT ? str.slice(0, CONSTANTS.MAX_STDOUT) : str;
}

const RELATION_RANK = { same_name_def: 0, caller: 1, shared_token: 2 };

function mergeSites(contributions) {
  const byKey = new Map();
  for (const c of contributions) {
    const key = `${c.path}:${c.line}`;
    let e = byKey.get(key);
    if (!e) { e = { path: c.path, line: c.line, score: 0, relation: c.relation, via: c.via, rank: 99 }; byKey.set(key, e); }
    e.score += c.score;
    const rank = RELATION_RANK[c.relation] ?? 99;
    if (rank < e.rank) { e.rank = rank; e.relation = c.relation; e.via = c.via; }
  }
  const byPath = new Map();
  for (const e of byKey.values()) {
    let p = byPath.get(e.path);
    if (!p) { p = { total: 0, lines: [] }; byPath.set(e.path, p); }
    p.total += e.score;
    p.lines.push(e);
  }
  const sites = [];
  for (const [p, agg] of byPath) {
    agg.lines.sort((a, b) => (b.score - a.score) || (a.line - b.line));
    const rep = agg.lines[0];
    sites.push({ path: p, line: rep.line, relation: rep.relation, via: rep.via, score: agg.total });
  }
  sites.sort((a, b) => (b.score - a.score) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) || (a.line - b.line));
  return sites;
}

/**
 * @param {object} opts
 * @param {string} opts.cwd
 * @param {(args:string[], o:{cwd:string,timeoutMs:number}) => Promise<{code:number, stdout:string}>} opts.run
 * @param {(absPath:string) => Promise<string>} opts.readFile
 * @param {number} [opts.maxSites]
 * @param {number} [opts.budgetMs]
 * @param {() => number} [opts.now]
 * @returns {Promise<object>} never rejects
 */
async function computeRelatedSites(opts) {
  opts = opts || {};
  if (typeof opts.cwd !== 'string' || !opts.cwd ||
      typeof opts.run !== 'function' || typeof opts.readFile !== 'function') {
    return fail('bad_input', 'cwd, run and readFile are required');
  }
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const start = now();
  const ctx = {
    cwd: opts.cwd,
    run: opts.run,
    readFile: opts.readFile,
    now,
    start,
    calls: 0,
    budgetMs: Number.isFinite(opts.budgetMs) ? opts.budgetMs : CONSTANTS.BUDGET_MS,
    maxSites: Number.isInteger(opts.maxSites) ? opts.maxSites : CONSTANTS.MAX_SITES,
  };
  try {
    return await computeInner(opts, ctx);
  } catch (e) {
    const kind = e && e.__kind;
    const detail = (e && e.detail) || (e && e.message) || String(e);
    if (kind === 'budget') return fail('budget_exceeded', detail);
    if (kind === 'bad_input') return fail('bad_input', detail);
    return fail('git_failed', detail);
  }
}

module.exports = {
  computeRelatedSites,
  parseUnifiedDiff,
  enclosingSymbol,
  distinctiveTokens,
  isTestPath,
  CONSTANTS,
};
