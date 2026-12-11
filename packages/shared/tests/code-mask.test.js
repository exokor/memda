'use strict';

// packages/shared/tests/code-mask.test.js — unit tests for packages/shared/code-mask.js.
// Pure functions only: no git, no temp repos, no fs at run time (fs is read once, at load, only to
// prove the module requires neither fs nor child_process).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { lineKinds, codePart } = require('../code-mask');

const MODULE_PATH = path.join(__dirname, '..', 'code-mask.js');

function text(lines) { return lines.join('\n'); }

// ---- Python --------------------------------------------------------------------------------

test('lineKinds(.py): # comments, statement docstrings, code, blanks', () => {
  const src = text([
    'import os',                        // 1 code
    '',                                 // 2 blank
    '# a comment line',                 // 3 comment
    'def f():',                         // 4 code
    '    """',                          // 5 doc (statement-level triple)
    '    inside the docstring',         // 6 doc
    '    """',                          // 7 doc
    '    x = 1  # trailing',            // 8 code
    '    y = "# not a comment"',        // 9 code
  ]);
  assert.deepEqual(lineKinds(src, '.py'),
    ['code', 'blank', 'comment', 'code', 'doc', 'doc', 'doc', 'code', 'code']);
});

test('lineKinds(.py): a prefixed triple quote (r""", rb\'\'\') is still a statement docstring', () => {
  const src = text([
    'def f():',
    '    r"""',
    '    prefixed prose',
    '    """',
    '    return 1',
  ]);
  assert.deepEqual(lineKinds(src, '.py'), ['code', 'doc', 'doc', 'doc', 'code']);
  // a prefixed triple that follows code is an ordinary code string, not a docstring
  assert.deepEqual(lineKinds('x = r"""a"""\n', '.py'), ['code']);
  assert.deepEqual(lineKinds("s = rb'''a'''\n", '.py'), ['code']);
});

test('lineKinds(.py): a triple-quoted string assigned on a code line stays code', () => {
  assert.deepEqual(lineKinds('x = """inline prose"""\n', '.py'), ['code']);
  assert.deepEqual(lineKinds("s = '''one line'''\n", '.py'), ['code']);
});

test('lineKinds(.py): a hunk that starts inside a docstring is doc', () => {
  const src = text(['def f():', '    """', '    text', '    """', '    return 1']);
  const kinds = lineKinds(src, '.py');
  assert.equal(kinds[2], 'doc');
});

test('codePart(.py): strips an unquoted trailing # comment only', () => {
  assert.equal(codePart('x = fetch_rows()  # kept for compat', '.py'), 'x = fetch_rows()  ');
  assert.equal(codePart('    return 1', '.py'), '    return 1');
  assert.equal(codePart('s = "# not a comment"', '.py'), 's = "# not a comment"');
  assert.equal(codePart('url = "http://x#y"  # real', '.py'), 'url = "http://x#y"  ');
});

// ---- JS / TS / Go --------------------------------------------------------------------------

test('lineKinds(.js): // lines and /* */ blocks are comments; code stays code', () => {
  const src = text([
    'const a = 1;',             // 1 code
    '// a line comment',        // 2 comment
    '/*',                       // 3 comment
    ' a block comment',         // 4 comment
    '*/',                       // 5 comment
    'const b = 2; // trailing', // 6 code
  ]);
  assert.deepEqual(lineKinds(src, '.js'),
    ['code', 'comment', 'comment', 'comment', 'comment', 'code']);
});

test('lineKinds(.ts)/(.jsx) mask the same as .js', () => {
  const src = text(['/* x', 'y */', 'const z = 1;']);
  assert.deepEqual(lineKinds(src, '.ts'), ['comment', 'comment', 'code']);
  assert.deepEqual(lineKinds(src, '.jsx'), ['comment', 'comment', 'code']);
});

test('lineKinds(.go): // and /* */ behave like JS', () => {
  const src = text(['package p', '// c', '/*', 'block', '*/', 'func f() {}']);
  assert.deepEqual(lineKinds(src, '.go'),
    ['code', 'comment', 'comment', 'comment', 'comment', 'code']);
});

test('codePart(.js): strips // and removes /* */ but respects strings', () => {
  assert.equal(codePart('const u = "http://x//y"; // real', '.js'), 'const u = "http://x//y"; ');
  assert.equal(codePart('x = 1 /* c */ y = 2', '.js'), 'x = 1  y = 2');
  assert.equal(codePart('const s = "/* not a comment */";', '.js'), 'const s = "/* not a comment */";');
  assert.equal(codePart('let t = `no // comment`;', '.js'), 'let t = `no // comment`;');
});

// ---- Ruby ----------------------------------------------------------------------------------

test('lineKinds(.rb): # comments and =begin/=end pods', () => {
  const src = text([
    'x = 1',            // 1 code
    '# a comment',      // 2 comment
    '=begin',           // 3 doc
    'embedded docs',    // 4 doc
    '=end',             // 5 doc
    'y = 2',            // 6 code
  ]);
  assert.deepEqual(lineKinds(src, '.rb'),
    ['code', 'comment', 'doc', 'doc', 'doc', 'code']);
});

test('codePart(.rb): strips an unquoted # but keeps it inside strings', () => {
  assert.equal(codePart('x = 1 # note', '.rb'), 'x = 1 ');
  assert.equal(codePart('s = "# not a comment"', '.rb'), 's = "# not a comment"');
});

// ---- fallbacks and purity ------------------------------------------------------------------

test('lineKinds: an unrecognized extension keeps every non-blank line as code', () => {
  assert.deepEqual(lineKinds('a\n\n# not special\n', '.txt'), ['code', 'blank', 'code']);
});

test('lineKinds: empty / non-string input yields []', () => {
  assert.deepEqual(lineKinds('', '.py'), []);
  assert.deepEqual(lineKinds(null, '.py'), []);
  assert.deepEqual(lineKinds(undefined, '.js'), []);
});

test('code-mask.js requires neither child_process nor fs and owns no timer', () => {
  const src = fs.readFileSync(MODULE_PATH, 'utf8');
  assert.doesNotMatch(src, /require\(\s*['"](?:node:)?child_process['"]\s*\)/);
  assert.doesNotMatch(src, /require\(\s*['"](?:node:)?fs(?:\/promises)?['"]\s*\)/);
  assert.doesNotMatch(src, /\bsetTimeout\b|\bsetInterval\b/);
});
