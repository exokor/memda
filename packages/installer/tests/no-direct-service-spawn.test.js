'use strict';

// The guard that keeps the ONE sanctioned way to run
// `systemctl`/`launchctl` in one place -- packages/installer/lib/service-exec.js (`makeServiceExec` /
// `realMigrateExec`).
//
// Why a scan and not a line grep: the tree legitimately SPELLS the binaries. `{ file: 'systemctl',
// args: [...] }` is a command PLAN (a description some exec runs) and the test doubles name the same
// basenames. What must not exist is a DIRECT child-process call whose FIRST argument is the
// service-manager binary: that is the shape that would run a real `systemctl --user stop`.
//
// Method (no glob dependency, no process spawn -- fs + a scanner only):
//   1. mask comments, and the contents of strings/templates/regexes EXCEPT a string that is the first
//      argument of a call (so the literal basename stays visible to the match below);
//   2. match the call shape on the masked source. A `\b` before the method name also covers the
//      member-call forms (`childProcess.spawnSync(`, `cp.execFileSync(`).
// The masking is length- and newline-preserving, so a match index maps 1:1 onto the original source.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const LIB_DIR = path.join(__dirname, '..', 'lib');
// The one module sanctioned to reach a real service manager, and the `fake-*` doubles whose whole job
// is to stand in for the binaries (`fake-service-manager.js`, `fake-machine.js`).
const EXCLUDED = new Set(['service-exec.js']);

// `\b` before the method name covers `childProcess.spawnSync(` and `cp.execFileSync(` too.
const CALL_RE = /\b(spawn|spawnSync|execFile|execFileSync|exec|execSync|fork)\s*\(\s*(['"`])(systemctl|launchctl)\2/g;

// A `/` right after one of these can only start a regex literal, never a division.
const REGEX_PREFIX_CHARS = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '~', '^', '<', '>']);
// ...or right after one of these keywords (`return /re/`, `typeof /re/`, ...).
const REGEX_PREFIX_WORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);

/**
 * Mask `source` so that only CODE is left visible, keeping a string/template literal that is the first
 * argument of a call (the position the detector matches). Comments, other string contents and regex
 * bodies are blanked to spaces; newlines survive, so masked offsets equal original offsets.
 */
function maskSource(source) {
  let out = '';
  let i = 0;
  let lastSig = ''; // last non-whitespace character emitted
  let word = ''; // trailing identifier of `out` (empty when the last character is not a word char)

  const emit = (ch) => {
    out += ch;
    if (!/\s/.test(ch)) lastSig = ch;
    word = /[A-Za-z0-9_$]/.test(ch) ? word + ch : '';
  };

  // `j` points just past the opening delimiter; returns the index just past the closing one.
  const endOfString = (quote, j) => {
    let k = j;
    let depth = 0; // `${ ... }` nesting inside a template literal
    while (k < source.length) {
      const ch = source[k];
      if (ch === '\\') { k += 2; continue; }
      if (quote === '`' && ch === '$' && source[k + 1] === '{') { depth += 1; k += 2; continue; }
      if (quote === '`' && depth > 0 && ch === '}') { depth -= 1; k += 1; continue; }
      if (depth === 0 && ch === quote) return k + 1;
      if (quote !== '`' && ch === '\n') return k; // an unterminated single-quoted string ends the line
      k += 1;
    }
    return source.length;
  };

  const endOfRegex = (j) => {
    let k = j;
    let inClass = false;
    while (k < source.length) {
      const ch = source[k];
      if (ch === '\\') { k += 2; continue; }
      if (ch === '\n') return j; // not a regex literal after all: leave the `/` as code
      if (inClass) { if (ch === ']') inClass = false; k += 1; continue; }
      if (ch === '[') { inClass = true; k += 1; continue; }
      if (ch === '/') {
        k += 1;
        while (k < source.length && /[a-z]/.test(source[k])) k += 1; // flags
        return k;
      }
      k += 1;
    }
    return j;
  };

  while (i < source.length) {
    const c = source[i];
    const next = source[i + 1];
    if (c === '/' && next === '/') {
      const nl = source.indexOf('\n', i);
      const stop = nl < 0 ? source.length : nl;
      out += ' '.repeat(stop - i);
      i = stop;
      continue;
    }
    if (c === '/' && next === '*') {
      const close = source.indexOf('*/', i + 2);
      const stop = close < 0 ? source.length : close + 2;
      out += source.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop;
      continue;
    }
    if (c === '/' && (lastSig === '' || REGEX_PREFIX_CHARS.has(lastSig) || REGEX_PREFIX_WORDS.has(word))) {
      const stop = endOfRegex(i + 1);
      if (stop > i + 1) {
        for (let k = i; k < stop; k += 1) emit(source[k]);
        i = stop;
        continue;
      }
    }
    if (c === "'" || c === '"' || c === '`') {
      const stop = endOfString(c, i + 1);
      const literal = source.slice(i, stop);
      // Only the FIRST argument of a call stays visible; every other literal is blanked.
      const keep = lastSig === '(';
      emit(c);
      for (let k = i + 1; k < stop; k += 1) emit(keep ? literal[k - i] : (source[k] === '\n' ? '\n' : ' '));
      i = stop;
      continue;
    }
    emit(c);
    i += 1;
  }
  return out;
}

/** Every direct child-process call whose first argument is the literal `systemctl`/`launchctl`. */
function findDirectServiceSpawns(source) {
  const masked = maskSource(source);
  const hits = [];
  for (const m of masked.matchAll(CALL_RE)) {
    const before = masked.slice(0, m.index);
    const line = before.split('\n').length;
    const column = m.index - (before.lastIndexOf('\n') + 1) + 1;
    hits.push({ line, column, snippet: m[0].replace(/\s+/g, ' ') });
  }
  return hits;
}

function listLibFiles(dir, out = []) {
  for (const name of fs.readdirSync(dir).sort()) {
    const abs = path.join(dir, name);
    const st = fs.lstatSync(abs);
    if (st.isDirectory()) listLibFiles(abs, out);
    else if (st.isFile() && name.endsWith('.js')) out.push(abs);
  }
  return out;
}

test('no file under packages/installer/lib spawns systemctl/launchctl directly (outside service-exec.js)', () => {
  const files = listLibFiles(LIB_DIR);
  assert.ok(files.length > 10, `expected to walk packages/installer/lib recursively, found ${files.length} .js files`);
  const offenders = [];
  for (const file of files) {
    const base = path.basename(file);
    if (EXCLUDED.has(base) || base.startsWith('fake-')) continue;
    for (const hit of findDirectServiceSpawns(fs.readFileSync(file, 'utf8'))) {
      offenders.push(`${path.relative(path.join(__dirname, '..'), file)}:${hit.line}:${hit.column}: ${hit.snippet}`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    'a direct child-process call naming a service-manager binary must go through packages/installer/lib/service-exec.js',
  );
});

test('the detector flags the call shapes it exists for and ignores the ones it must not', () => {
  // Flagged: a literal service-manager binary as the FIRST argument.
  assert.deepEqual(
    findDirectServiceSpawns("const { spawnSync } = require('node:child_process');\nspawnSync('systemctl', ['--user', 'stop', 'x']);").map((h) => h.snippet),
    ["spawnSync('systemctl'"],
  );
  assert.deepEqual(
    findDirectServiceSpawns('child_process.execFileSync("launchctl", [])').map((h) => h.snippet),
    ['execFileSync("launchctl"'],
  );
  // A member call is the same shape (`\b` covers the `.`).
  assert.deepEqual(findDirectServiceSpawns('cp.execFileSync("launchctl", [])').length, 1);

  // Ignored: the literal inside a comment, inside a string, or as a command PLAN.
  assert.deepEqual(findDirectServiceSpawns("// spawnSync('systemctl')"), []);
  assert.deepEqual(findDirectServiceSpawns('const s = "spawnSync(\'systemctl\')"'), []);
  assert.deepEqual(findDirectServiceSpawns("{ file: 'systemctl', args: [] }"), []);
  // Ignored: a plan whose basename is under an indirection.
  assert.deepEqual(findDirectServiceSpawns("nodeChild.spawnSync(cmd, args, { encoding: 'utf8' });"), []);
  // ...and a block comment / template literal holding the shape does not count either.
  assert.deepEqual(findDirectServiceSpawns("/* spawnSync('systemctl') */"), []);
  assert.deepEqual(findDirectServiceSpawns('const s = `spawnSync(\'systemctl\')`;'), []);
  // Reported position is 1-based and taken from the original source.
  assert.deepEqual(findDirectServiceSpawns("\nexec('launchctl', ['print']);")[0], {
    line: 2,
    column: 1,
    snippet: "exec('launchctl'",
  });
});
