'use strict';

// The `shape` check, in-process. Unit tier -- the rule table, the masking lexer and the value-free
// hits, all against strings this file builds at run time. The end-to-end run through `cli.js scan
// --staged` (a fixture git repo, a child process) lives in
// tests-integration/privacy-shape-staged.test.js.
//
// EVERY value here is SYNTHETIC and built at run time: a date, a doc name and an id are assembled
// from parts so the literal pattern never sits in the public tree, and nothing here reproduces a real
// document, session or phrase. The example names are invented.

const assert = require('node:assert/strict');
const test = require('node:test');

const shape = require('../tools/privacy/shape-rules');

/** Join parts into one string, so a rule-shaped literal never appears in this file. */
const L = (...parts) => parts.join('');

/** A synthetic ISO date, e.g. 2025-01-02, assembled from parts. */
const iso = (year, month, day) => [year, month, day].join('-');

/** A synthetic dated document name, assembled from parts. */
const doc = (name, year, month, day, ext) => [name, year, month, day].join('-') + ext;

/** The hit list as `rule@line` strings, which is what a reader of this test wants to see. */
const at = (text, file) => shape.scanText(text, { path: file }).map((hit) => `${hit.rule}@${hit.line}`);

test('the rule table is the contract: four rank rules, two block rules, one non-regex scorer', () => {
  assert.equal(shape.CHECK_ID, 'shape');
  assert.deepEqual(shape.RULES.map((rule) => [rule.id, rule.tier, rule.scope]),
    [
      ['dated-design-doc', 'block', 'any'],
      ['comment-iso-date', 'block', 'comment'],
      ['coordination-id', 'rank', 'any'],
      ['work-label', 'rank', 'comment'],
      ['provenance-word', 'rank', 'any'],
      ['quoted-prose', 'rank', 'string'],
    ]);
  for (const rule of shape.RULES) {
    if (rule.id === 'quoted-prose') assert.equal(rule.re, null);
    else assert.ok(rule.re instanceof RegExp, `${rule.id} carries its pattern`);
  }
});

test('langOf: a known extension names a language, anything else is null', () => {
  assert.equal(shape.langOf('a/b/c.ts'), 'js');
  assert.equal(shape.langOf('x.py'), 'py');
  assert.equal(shape.langOf('x.sh'), 'sh');
  assert.equal(shape.langOf('x.md'), 'md');
  assert.equal(shape.langOf('x.html'), 'html');
  assert.equal(shape.langOf('x.json'), 'json');
  assert.equal(shape.langOf('x.txt'), null);
  assert.equal(shape.langOf('no-extension'), null);
  assert.equal(shape.langOf(undefined), null);
});

test('dated-design-doc: a dated document name fires anywhere; an undated one does not', () => {
  const name = doc('sample-notes', '2025', '01', '02', '.html');
  assert.deepEqual(at(`see ${name} for the detail`, 'x.js'), ['dated-design-doc@1']);
  // The same name with no date, and a date with no document extension, stay clean.
  assert.deepEqual(at('see sample-notes.html for the detail', 'x.js'), []);
  assert.deepEqual(at(`see sample-notes-${iso('2025', '01', '02')} for the detail`, 'x.js'), []);
  // `.md` is the other accepted extension, and the rule is case-insensitive.
  assert.deepEqual(at(`see ${doc('sample-notes', '2025', '01', '02', '.md').toUpperCase()}`, 'x.txt'),
    ['dated-design-doc@1']);
});

test('comment-iso-date: a date in a comment fires; the same date in code or a string does not', () => {
  const date = iso('2025', '06', '15');
  assert.deepEqual(at(`// released ${date}`, 'x.js'), ['comment-iso-date@1']);
  assert.deepEqual(at(`const d = ${date};`, 'x.js'), []);
  assert.deepEqual(at(`const d = '${date}';`, 'x.js'), []);
  // A year outside the rule's window is not its business.
  assert.deepEqual(at(`// released ${iso('2023', '06', '15')}`, 'x.js'), []);
  assert.deepEqual(at(`# released ${date}`, 'x.py'), ['comment-iso-date@1']);
  assert.deepEqual(at(`echo hi # released ${date}`, 'x.sh'), ['comment-iso-date@1']);
});

test('coordination-id: an id of twelve-plus hex fires; a short or non-hex one does not', () => {
  const id = L('rul_', 'a1b2c3d4e5f6');
  assert.deepEqual(at(`ref ${id} here`, 'x.js'), ['coordination-id@1']);
  assert.deepEqual(at(`ref ${L('ses_', '0011223344556677')} here`, 'x.js'), ['coordination-id@1']);
  assert.deepEqual(at(`ref ${L('rul_', 'a1b2c3')} here`, 'x.js'), []);
  assert.deepEqual(at(`ref ${L('rul_', 'zzzzzzzzzzzz')} here`, 'x.js'), []);
  // The same id in ordinary (non-comment) code is still an any-scope hit.
  assert.deepEqual(at(`const id = '${id}';`, 'x.js'), ['coordination-id@1']);
});

test('work-label: a label inside a comment fires; the same text in code does not', () => {
  const label = L('W', 'P-', '3');
  assert.deepEqual(at(`// fix ${label} next`, 'x.js'), ['work-label@1']);
  assert.deepEqual(at(`const x = '${label}';`, 'x.js'), []);
  assert.deepEqual(at(`// see ${L('A', 'C-', '12')} and ${L('D-', '7')}`, 'x.js'), ['work-label@1']);
  assert.deepEqual(at('// ordinary prose about the fix', 'x.js'), []);
});

test('provenance-word: a provenance phrase fires; a longer word that merely starts alike does not', () => {
  assert.deepEqual(at(`this is ${L('verb', 'atim')}`, 'x.js'), ['provenance-word@1']);
  assert.deepEqual(at(`a ${L('real ', 'session')} of it`, 'x.js'), ['provenance-word@1']);
  assert.deepEqual(at(`the ${L('owner ', 'said')} it`, 'x.js'), ['provenance-word@1']);
  assert.deepEqual(at('this is verbosity of a kind', 'x.js'), []);
  assert.deepEqual(at('a real number', 'x.js'), []);
});

test('quoted-prose: a long spoken string scores; prose that is too short or too code-like does not', () => {
  const prose = L('the owner said this is', ' exactly what we had written down before');
  const hits = shape.scanText(`const q = "${prose}";\n`, { path: 'x.js' });
  const proseHit = hits.find((hit) => hit.rule === 'quoted-prose');
  assert.ok(proseHit, 'the long spoken string is reported');
  assert.equal(proseHit.tier, 'rank');
  assert.ok(proseHit.score >= 1, 'the surrounding provenance words score it');
  // Too short, and a string with no personal pronoun, are both clean.
  assert.equal(shape.scanText('const q = "the owner said";\n', { path: 'x.js' })
    .some((hit) => hit.rule === 'quoted-prose'), false);
  assert.equal(shape.scanText('const q = "a long line of text without any of the pronouns here";\n', { path: 'x.js' })
    .some((hit) => hit.rule === 'quoted-prose'), false);
  // Two code-like tokens (a path and a camelCase name) put it back below the threshold.
  const codey = 'the owner said to run src/app/thing.js and then call renderWidget before we ship it';
  assert.equal(shape.scanText(`const q = "${codey}";\n`, { path: 'x.js' })
    .some((hit) => hit.rule === 'quoted-prose'), false);
});

test('synthetic markers suppress a block hit on their line, and never a rank hit', () => {
  const date = iso('2025', '06', '15');
  assert.deepEqual(at(`// released ${date} synthetic sample`, 'x.js'), []);
  assert.deepEqual(at(`// released ${date} see example.com`, 'x.js'), []);
  assert.deepEqual(at(`// released ${iso('2099', '06', '15')}`, 'x.js'), []);
  assert.deepEqual(at(`// released ${iso('2019', '06', '15')}`, 'x.js'), []);
  // A rank hit is advisory and is not suppressed by the same marker.
  assert.deepEqual(at(`// ${L('rul_', 'a1b2c3d4e5f6')} synthetic`, 'x.js'), ['coordination-id@1']);
});

test('an unknown language masks nothing: only the any-scope rules run, over whole lines', () => {
  const date = iso('2025', '06', '15');
  assert.deepEqual(at(`// released ${date}`, 'x.unknownext'), []);
  assert.deepEqual(at(`see ${doc('sample-notes', '2025', '01', '02', '.md')}`, 'x.unknownext'),
    ['dated-design-doc@1']);
  assert.deepEqual(at(`ref ${L('rul_', 'a1b2c3d4e5f6')}`, 'x.unknownext'), ['coordination-id@1']);
});

test('the masking lexer: a string hides a comment, and a comment hides a string', () => {
  // `//` inside a string literal is not a comment.
  assert.deepEqual(shape.spansOf('const u = "http://x";', 'js'), [{ start: 10, end: 20, kind: 'string' }]);
  assert.deepEqual(shape.spansOf("const v = 'a // b';", 'js'), [{ start: 10, end: 18, kind: 'string' }]);
  // A block comment containing an apostrophe is ONE comment, not a string.
  assert.deepEqual(shape.spansOf("/* don't */", 'js'), [{ start: 0, end: 11, kind: 'comment' }]);
  // A template literal is one string, and the `${}` inside it opens no comment.
  const tplSrc = 'const s = `hi ${name} // not a comment`;';
  const tpl = shape.spansOf(tplSrc, 'js');
  assert.equal(tpl.length, 1);
  assert.equal(tpl[0].kind, 'string');
  assert.equal(tplSrc.slice(tpl[0].start, tpl[0].end), '`hi ${name} // not a comment`');
  // A regular-expression literal consumes its own slashes, so the comment after it is still found.
  const reSrc = 'const re = /\\/\\//; // real comment\n';
  assert.deepEqual(shape.spansOf(reSrc, 'js'),
    [{ start: reSrc.indexOf('// real comment'), end: reSrc.length - 1, kind: 'comment' }]);
  // Division is not a regex, and the comment after it is still found.
  const divSrc = 'const q = a / b; // real comment\n';
  assert.deepEqual(shape.spansOf(divSrc, 'js'),
    [{ start: divSrc.indexOf('// real comment'), end: divSrc.length - 1, kind: 'comment' }]);
  // A regex a KEYWORD can only precede (return/typeof/case) is consumed whole, so the `\//` inside it
  // opens no comment; the real comment after it is still the only span.
  const bs = String.fromCharCode(92); // a backslash, without doubling it in this file
  const kwSrc = `function f(){ return /x${bs}//; } // real comment\n`;
  assert.deepEqual(shape.spansOf(kwSrc, 'js'),
    [{ start: kwSrc.indexOf('// real comment'), end: kwSrc.length - 1, kind: 'comment' }]);
  assert.deepEqual(shape.spansOf(`switch (c) { case /a${bs}//: break; }\n`, 'js'), []);
  // An unknown language masks nothing at all.
  assert.deepEqual(shape.spansOf('x = 1 # nope\n', 'nope'), []);
});

test('a real comment after a slash-heavy string is still judged, and no hit carries the value', () => {
  const date = iso('2025', '06', '15');
  const text = `const u = "http://x"; // released ${date}\nconst re = /\\/\\//; // ${date}\n`;
  assert.deepEqual(at(text, 'x.js'), ['comment-iso-date@1', 'comment-iso-date@2']);
  // Nothing but a line, a rule and a tier leaves the module: the matched characters are not carried.
  for (const hit of shape.scanText(text, { path: 'x.js' })) {
    assert.deepEqual(Object.keys(hit).sort(), ['line', 'rule', 'tier']);
    assert.equal(JSON.stringify(hit).includes(date), false);
  }
  assert.equal(JSON.stringify(shape.scanText(text, { path: 'x.js' })).includes(date), false);
});

test('non-string input is treated as empty, never as a crash', () => {
  assert.deepEqual(shape.scanText(undefined, { path: 'x.js' }), []);
  assert.deepEqual(shape.scanText(null, { path: 'x.js' }), []);
  assert.deepEqual(shape.scanText('', { path: 'x.js' }), []);
});
