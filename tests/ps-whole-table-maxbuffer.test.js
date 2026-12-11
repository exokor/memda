'use strict';

// A static guard so no whole-table `ps`
// call lands without an explicit `maxBuffer`. A whole-table `ps -axo pid=,command=` can print more
// than Node's 1 MiB child_process default, which terminates the child with ENOBUFS.
//
// Test 1 walks the repo for call sites. Test 2 pins psCallSites' own behaviour on inline fixtures.
// This file spawns nothing and requires no child_process (the root tests/ tier forbids spawning).
// Test 1 scans this file too, so Test 2's fixtures never spell a whole call inside one literal.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const SKIP_DIRS = new Set(['node_modules', 'dist', 'vendor', 'fixtures']);
const SOURCE_EXTENSIONS = new Set(['.js', '.cjs', '.mjs']);

// argv form: the program name is its own literal, args follow as an array.
const ARGV_FORM = /\b(execFileSync|execFile|spawnSync|spawn|execSync|exec)\s*\(\s*(['"`])ps\2/g;
// shell-string form: the whole command line is one literal, flags parsed from the string.
const SHELL_FORM = /\b(execSync|exec)\s*\(\s*(['"`])ps\s/g;
// a whole-table flag: letters only (e.g. -axo, ax, -Ao, -axEo), carrying a|A|e.
const FLAG_TOKEN = /^-?[A-Za-z]+$/;
const TABLE_LETTER = /[aAe]/;

// Blanks the *contents* of string/template literals, comments and regex literals while keeping every
// delimiter and newline, so offsets and line numbers are stable and a ')' inside a literal or a
// comment cannot end a call.
function maskNonCode(source) {
  const chars = source.split('');
  const blank = (from, to) => {
    for (let k = from; k < to; k += 1) if (chars[k] !== '\n') chars[k] = ' ';
  };
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '"' || ch === "'" || ch === '`') {
      const end = endOfQuote(source, i);
      blank(i + 1, end);
      i = end + 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      const end = source.indexOf('\n', i);
      const stop = end === -1 ? source.length : end;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end === -1 ? source.length : end + 2;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (ch === '/' && startsRegex(source, i)) {
      const end = endOfRegex(source, i);
      blank(i + 1, end);
      i = end + 1;
      continue;
    }
    i += 1;
  }
  return chars.join('');
}

// index of the closing quote, or source.length when unterminated.
function endOfQuote(source, start) {
  const quote = source[start];
  for (let i = start + 1; i < source.length; i += 1) {
    if (source[i] === '\\') { i += 1; continue; }
    if (source[i] === quote) return i;
  }
  return source.length;
}

// a '/' starts a regex literal unless the previous significant character can end an expression.
function startsRegex(source, index) {
  for (let i = index - 1; i >= 0; i -= 1) {
    if (/\s/.test(source[i])) continue;
    return '([{,;=:!&|?+-*%^~<>'.includes(source[i]);
  }
  return true;
}

// index of the closing '/', or index when this '/' turns out not to open a regex.
function endOfRegex(source, start) {
  let inClass = false;
  for (let i = start + 1; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '\\') { i += 1; continue; }
    if (ch === '\n') return start;
    if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) return i;
  }
  return start;
}

// index of the delimiter matching the one at openIndex in masked code, or -1.
function matchGroup(masked, openIndex) {
  const open = masked[openIndex];
  const close = open === '(' ? ')' : open === '[' ? ']' : null;
  if (close === null) return -1;
  let depth = 0;
  for (let i = openIndex; i < masked.length; i += 1) {
    if (masked[i] === open) depth += 1;
    else if (masked[i] === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// the contents of every string/template literal in a snippet, in order.
function stringLiterals(snippet) {
  const found = [];
  let i = 0;
  while (i < snippet.length) {
    const ch = snippet[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      const end = endOfQuote(snippet, i);
      found.push(snippet.slice(i + 1, end));
      i = end + 1;
      continue;
    }
    i += 1;
  }
  return found;
}

// the tokens of an argv-form call: the string literals inside the first [...] after the program name.
function argvTokens(source, masked, from) {
  const open = masked.indexOf('[', from);
  if (open === -1) return [];
  const close = matchGroup(masked, open);
  if (close === -1) return [];
  return stringLiterals(source.slice(open + 1, close));
}

/**
 * Find every whole-table `ps` call site in a JS source string.
 * @param {string} source
 * @returns {Array<{line: number, fn: string, args: string, wholeTable: boolean, hasMaxBuffer: boolean}>}
 * line = 1-based line of the call; args = the raw text after the program literal (trimmed);
 * wholeTable = no '-p' token and some letters-only flag token carrying a|A|e;
 * hasMaxBuffer = the call extent mentions maxBuffer.
 */
function psCallSites(source) {
  const masked = maskNonCode(source);
  const sites = [];
  const seen = new Set();

  const record = (match, shellForm) => {
    const callOpen = match.index + match[0].indexOf('(');
    const callClose = matchGroup(masked, callOpen);
    if (callClose === -1 || seen.has(callOpen)) return;
    seen.add(callOpen);

    const programOpen = match.index + match[0].indexOf(match[2]);
    const programClose = endOfQuote(source, programOpen);
    const tokens = shellForm
      ? source.slice(programOpen + 1, programClose).split(/\s+/).filter(Boolean)
      : argvTokens(source, masked, programClose + 1);

    sites.push({
      line: source.slice(0, match.index).split('\n').length,
      fn: match[1],
      args: source.slice(programClose + 1, callClose).trim(),
      wholeTable: !tokens.includes('-p') && tokens.some((t) => FLAG_TOKEN.test(t) && TABLE_LETTER.test(t)),
      hasMaxBuffer: /\bmaxBuffer\b/.test(source.slice(callOpen, callClose + 1)),
    });
  };

  for (const match of source.matchAll(ARGV_FORM)) record(match, false);
  for (const match of source.matchAll(SHELL_FORM)) record(match, true);
  return sites.sort((a, b) => a.line - b.line);
}

// every *.js|*.cjs|*.mjs under dir, skipping node_modules/dist/vendor/fixtures and every dot-dir.
function sourceFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      sourceFiles(path.join(dir, entry.name), out);
    } else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

test('every whole-table ps call in the repo passes maxBuffer', () => {
  const files = sourceFiles(REPO_ROOT);
  const violations = [];
  for (const file of files) {
    for (const site of psCallSites(fs.readFileSync(file, 'utf8'))) {
      if (site.wholeTable && !site.hasMaxBuffer) {
        violations.push(`${path.relative(REPO_ROOT, file)}:${site.line}`);
      }
    }
  }
 // guards a vacuous pass: a broken walk must not read as "no violations".
  assert.ok(files.length > 100, `expected to scan the repo, scanned ${files.length} files`);
  assert.deepEqual(
    violations,
    [],
    `whole-table ps call(s) without maxBuffer (${violations.length}) — add maxBuffer:\n${violations.join('\n')}`,
  );
});

// Test 1 scans this file, so fixtures below are assembled from a function name plus its argument
// text: a whole call spelled inside one literal here would be reported by Test 1.
const call = (fn, args) => fn + args;

test('meta: argv whole-table call without maxBuffer is flagged', () => {
  const sites = psCallSites(call('execFileSync', "('ps', ['-axo', 'pid,command'], { encoding: 'utf8' })"));
  assert.equal(sites.length, 1);
  assert.equal(sites[0].fn, 'execFileSync');
  assert.equal(sites[0].line, 1);
  assert.equal(sites[0].wholeTable, true);
  assert.equal(sites[0].hasMaxBuffer, false);
});

test('meta: argv whole-table call with maxBuffer is not flagged', () => {
  const sites = psCallSites(
    call('execFileSync', "('ps', ['-axo', 'pid,command'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })"),
  );
  assert.equal(sites.length, 1);
  assert.equal(sites[0].wholeTable, true);
  assert.equal(sites[0].hasMaxBuffer, true);
});

test('meta: a scoped call with a separate -p token is not whole-table', () => {
  const sites = psCallSites(call('execFileSync', "('ps', ['-o', 'ppid=', '-p', String(pid)])"));
  assert.equal(sites.length, 1);
  assert.equal(sites[0].wholeTable, false);
});

test('meta: shell-string whole-table call without maxBuffer is flagged', () => {
  const sites = psCallSites(call('execSync', "('ps -axo pid,command')"));
  assert.equal(sites.length, 1);
  assert.equal(sites[0].fn, 'execSync');
  assert.equal(sites[0].wholeTable, true);
  assert.equal(sites[0].hasMaxBuffer, false);
});

test('meta: an eww flag with a separate -p token is not whole-table', () => {
  const sites = psCallSites(call('execFileSync', "('ps', ['eww', '-p', String(pid)])"));
  assert.equal(sites.length, 1);
  assert.equal(sites[0].wholeTable, false);
});

test('meta: a ) inside a literal does not end the call extent', () => {
  const sites = psCallSites(call('execFileSync', "('ps', ['-axo', 'pid'], { input: ')', maxBuffer: 1 })"));
  assert.equal(sites.length, 1);
  assert.equal(sites[0].wholeTable, true);
  assert.equal(sites[0].hasMaxBuffer, true);
});
