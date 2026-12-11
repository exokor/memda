'use strict';

/**
 * Acceptance tests for public/js/pasted-content.js.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const PC = require('../public/js/pasted-content.js');

const FIXTURE_PATH = path.join(__dirname, 'fixtures', 'pasted-content', 'sample-paste.txt');
const FIXTURE = fs.readFileSync(FIXTURE_PATH, 'utf8');

function segLenSum(segs) {
  return segs.reduce(function(n, s) { return n + s.text.length; }, 0);
}

/** Characters removed by the wrapper = input minus the concatenated segment texts. */
function removedCount(input, segs) {
  return input.length - segLenSum(segs);
}

// `segs` is the exact expected `segments()` output; `removed` is the number of
// wrapper characters (tags + the opener/closer owned newlines + up to 2 further
// newlines per side) computed by hand from the tags and owned newlines.
const CASES = [
  {
    name: '1 a paste alone',
    input: '<pasted_content id="ab12">\nX\n</pasted_content id="ab12">',
    segs: [{ kind: 'paste', text: 'X', id: 'ab12' }],
    removed: 55, // 26 + 27 tags + opener '\n' + closer '\n'
  },
  {
    name: '2 typed text before AND after a paste',
    input: 'look:\n<pasted_content id="ab12">\nX\n</pasted_content id="ab12">\nthanks',
    segs: [
      { kind: 'typed', text: 'look:' },
      { kind: 'paste', text: 'X', id: 'ab12' },
      { kind: 'typed', text: 'thanks' },
    ],
    removed: 57, // 53 tags + 4 newlines
  },
  {
    name: '3 two pastes with different ids in one message',
    input: '<pasted_content id="aaaa">\nA\n</pasted_content id="aaaa">\n\n'
      + '<pasted_content id="bbbb">\nB\n</pasted_content id="bbbb">',
    segs: [
      { kind: 'paste', text: 'A', id: 'aaaa' },
      { kind: 'paste', text: 'B', id: 'bbbb' },
    ],
    removed: 112, // 106 tags + 6 newlines (the shared '\n\n' is owned once)
  },
  {
    name: '4 lookalike tag inside the body stays verbatim',
    input: '<pasted_content id="ab12">\n'
      + 'see <pasted_content id="1">Read the <b>evidence</b></pasted_content>\n'
      + '</pasted_content id="ab12">',
    segs: [{
      kind: 'paste',
      text: 'see <pasted_content id="1">Read the <b>evidence</b></pasted_content>',
      id: 'ab12',
    }],
    removed: 55,
  },
  {
    name: '5 mismatched closing id is ordinary typed text',
    input: '<pasted_content id="ab12">\nX\n</pasted_content id="cd34">',
    segs: [{ kind: 'typed', text: '<pasted_content id="ab12">\nX\n</pasted_content id="cd34">' }],
    removed: 0,
  },
  {
    name: '6a an unclosed opener',
    input: '<pasted_content id="ab12">\nhello',
    segs: [{ kind: 'typed', text: '<pasted_content id="ab12">\nhello' }],
    removed: 0,
  },
  {
    name: '6b an unopened closer',
    input: 'hello\n</pasted_content id="ab12">',
    segs: [{ kind: 'typed', text: 'hello\n</pasted_content id="ab12">' }],
    removed: 0,
  },
  {
    name: '6c a bare closing tag',
    input: '</pasted_content>',
    segs: [{ kind: 'typed', text: '</pasted_content>' }],
    removed: 0,
  },
  {
    name: '7 text with no wrapper',
    input: 'just some typed text\nover two lines',
    segs: [{ kind: 'typed', text: 'just some typed text\nover two lines' }],
    removed: 0,
    identical: true, // unwrap/toMarkdown must return the identical string
  },
  {
    name: '8 an opener with trailing text on the same line',
    input: '<pasted_content id="ab12"> hello\nX\n</pasted_content id="ab12">',
    segs: [{
      kind: 'typed',
      text: '<pasted_content id="ab12"> hello\nX\n</pasted_content id="ab12">',
    }],
    removed: 0,
  },
  {
    name: '9 three leading newlines before the opener',
    input: '\n\n\n<pasted_content id="ab12">\nX\n</pasted_content id="ab12">',
    segs: [
      { kind: 'typed', text: '\n' },
      { kind: 'paste', text: 'X', id: 'ab12' },
    ],
    removed: 57, // 53 tags + 4 owned newlines; the third leading '\n' stays
  },
];

// The invented sample fixture (tests/fixtures/pasted-content/sample-paste.txt).
test('sample fixture segments into one paste and one typed segment', function() {
  const segs = PC.segments(FIXTURE);
  assert.strictEqual(segs.length, 2);
  assert.strictEqual(segs[0].kind, 'paste');
  assert.strictEqual(segs[0].id, 'c2f7');
  assert.ok(segs[0].text.startsWith('~/sample-project → bash scripts/build.sh'), 'body start: ' + JSON.stringify(segs[0].text.slice(0, 24)));
  assert.ok(segs[0].text.endsWith('ok   out/gamma.txt\ndone'), 'body end: ' + JSON.stringify(segs[0].text.slice(-20)));
  assert.ok(!segs[0].text.endsWith('\n'), 'body must not end with a newline');
  assert.deepStrictEqual(segs[1], { kind: 'typed', text: ' - is your approach safe?' });

  assert.strictEqual(PC.hasWrapper(FIXTURE), true);
  assert.ok(!PC.unwrap(FIXTURE).includes('pasted_content'), 'unwrap must not contain the wrapper');
  assert.ok(PC.toMarkdown(FIXTURE).startsWith('```text\n'), 'toMarkdown must open a text fence');
});

// Each case is its own test().
for (const c of CASES) {
  test('pasted segment: ' + c.name, function() {
    assert.deepStrictEqual(PC.segments(c.input), c.segs);
    if (c.identical) {
      assert.strictEqual(PC.unwrap(c.input), c.input);
      assert.strictEqual(PC.toMarkdown(c.input), c.input);
      assert.strictEqual(PC.hasWrapper(c.input), false);
    }
  });
}

// Round trip: segment lengths + removed wrapper characters === input length.
test('round trip for the fixture and every case', function() {
  // fixture: 2 leading '\n' + 26 tag + 1 '\n' + 1 '\n' + 27 tag + 2 trailing '\n' = 59
  assert.strictEqual(removedCount(FIXTURE, PC.segments(FIXTURE)), 59);
  assert.strictEqual(FIXTURE.length, segLenSum(PC.segments(FIXTURE)) + 59);
  for (const c of CASES) {
    const segs = PC.segments(c.input);
    const removed = removedCount(c.input, segs);
    assert.strictEqual(
      removed,
      c.removed,
      'case "' + c.name + '": removed ' + removed + ' !== expected ' + c.removed
    );
    assert.strictEqual(c.input.length, segLenSum(segs) + removed);
  }
});

// A 4-backtick line forces a 5-backtick fence that renders as one code block.
test('toMarkdown fences a 4-backtick body with 5 backticks', function() {
  const input = '<pasted_content id="ab12">\nline\n````\nmore\n</pasted_content id="ab12">';
  const body = 'line\n````\nmore';
  assert.strictEqual(PC.segments(input)[0].text, body);

  const out = PC.toMarkdown(input);
  assert.ok(out.startsWith('`````text\n'), 'expected a 5-backtick fence, got ' + JSON.stringify(out.slice(0, 12)));

  const { marked } = require('marked');
  const html = marked.parse(out);
  const openTag = '<pre><code class="language-text">';
  assert.strictEqual(html.split(openTag).length - 1, 1, 'exactly one language-text code block: ' + html);
  const start = html.indexOf(openTag) + openTag.length;
  const end = html.indexOf('</code>', start);
  assert.strictEqual(decodeEntities(html.slice(start, end)), body + '\n');
});

// Hostile input: 20k unmatched openers + a 1 MB tail is one typed segment. This is also the
// linearity guard, with no clock read (test-timing-lint TM-2 forbids wall-clock budgets): the linear
// scan does this in ~2 ms, while a lazy-body regex that rescans the tail per unmatched opener needs
// ~2e10 character steps and trips the unit tier's hang guard instead of passing slowly.
test('20k unmatched openers + 1 MB tail stay typed text', function() {
  const big = '<pasted_content id="abcd">\n'.repeat(20000) + 'x'.repeat(1024 * 1024);
  const segs = PC.segments(big);
  assert.strictEqual(segs.length, 1);
  assert.strictEqual(segs[0].text, big);
});

// CRLF: a tag line ending in '\r' is not Claude Code's wrapper (transcripts are LF), so it stays
// typed text and no '\r' can leak into a paste body.
test('CRLF tag lines are typed text, not a wrapper', function() {
  const input = 'a\r\n<pasted_content id="ab12">\r\nX\r\n</pasted_content id="ab12">\r\nb';
  assert.deepStrictEqual(PC.segments(input), [{ kind: 'typed', text: input }]);
  assert.strictEqual(PC.hasWrapper(input), false);
});

test('an empty paste body removes both tags and leaves the typed text', function() {
  const input = 'before\n<pasted_content id="ab12">\n</pasted_content id="ab12">\nafter';
  const segs = PC.segments(input);
  assert.deepStrictEqual(segs.map((s) => s.kind), ['typed', 'typed']);
  assert.ok(!PC.unwrap(input).includes('pasted_content'), PC.unwrap(input));
});

test('two adjacent pastes sharing owned newlines', function() {
  const input = '<pasted_content id="aaaa">\nA\n</pasted_content id="aaaa">\n\n<pasted_content id="bbbb">\nB\n</pasted_content id="bbbb">';
  assert.deepStrictEqual(PC.segments(input), [
    { kind: 'paste', text: 'A', id: 'aaaa' },
    { kind: 'paste', text: 'B', id: 'bbbb' },
  ]);
});

test('previewText drops a leading opener whose closer was truncated away, and unwraps complete pastes', function() {
  assert.strictEqual(PC.previewText('<pasted_content id="ab12">\nLong prefix cut off here'), 'Long prefix cut off here');
  assert.strictEqual(PC.previewText('\n\n<pasted_content id="ab12">\nX\n</pasted_content id="ab12">\n\nthanks'), 'X\n\nthanks');
  assert.strictEqual(PC.previewText('plain text'), 'plain text');
  assert.strictEqual(PC.previewText('<pasted_content id="1">lookalike'), '<pasted_content id="1">lookalike');
});

// API null/undefined/empty input, and the browser-side UMD export.
test('API null/undefined/empty input', function() {
  for (const value of [null, undefined, '']) {
    assert.deepStrictEqual(PC.segments(value), []);
    assert.strictEqual(PC.unwrap(value), '');
    assert.strictEqual(PC.toMarkdown(value), '');
    assert.strictEqual(PC.hasWrapper(value), false);
    assert.strictEqual(PC.soleBody(value), null);
  }
});

// ---------------------------------------------------------------------------------------------------
// soleBody — the body of a prompt that is exactly ONE paste block and nothing else.
// ---------------------------------------------------------------------------------------------------

const BLOCK = '<pasted_content id="0b1c">\nX\n</pasted_content id="0b1c">';

// The wrapped shape Claude Code stores for a multi-line PTY delivery.
test('soleBody returns the body of the one wrapped block', function() {
  assert.strictEqual(PC.soleBody('\n\n' + BLOCK + '\n'), 'X');
  assert.strictEqual(PC.soleBody(BLOCK), 'X');
  // Leading/trailing whitespace only — trimmed before the segment test.
  assert.strictEqual(PC.soleBody('\n' + BLOCK + '\n\n'), 'X');
  assert.strictEqual(PC.soleBody('  \n\t' + BLOCK + '  \n'), 'X');
});

// Anything composed around the block (or no block at all) is not a sole body.
test('soleBody is null unless the whole prompt is exactly one block', function() {
  const cases = [
    ['no block at all', 'just some typed text\nover two lines'],
    ['two blocks', '<pasted_content id="aaaa">\nA\n</pasted_content id="aaaa">\n\n<pasted_content id="bbbb">\nB\n</pasted_content id="bbbb">'],
    ['typed text before the block', 'hi ' + BLOCK],
    ['typed text after the block', BLOCK + '\nthanks'],
    ['a bare closing tag', '</pasted_content>'],
    ['an unclosed opener', '<pasted_content id="0b1c">\nhello'],
    ['an unopened closer', 'hello\n</pasted_content id="0b1c">'],
    ['a mismatched closer id', '<pasted_content id="0b1c">\nX\n</pasted_content id="cd34">'],
    ['an opener with trailing text on its line', '<pasted_content id="0b1c"> hello\nX\n</pasted_content id="0b1c">'],
    ['an empty block only', '<pasted_content id="0b1c">\n</pasted_content id="0b1c">'],
  ];
  for (const [name, input] of cases) {
    assert.strictEqual(PC.soleBody(input), null, name);
  }
});

// The sole body is byte-identical to unwrap() for a single block, and the block's own
// text is never re-processed (a lookalike tag inside the body stays body text).
test('soleBody === unwrap() for one wrapped block, byte for byte', function() {
  const inputs = [
    '\n\n' + BLOCK + '\n',
    BLOCK,
    '<pasted_content id="ab12">\nline\n````\nmore\n</pasted_content id="ab12">',
    '<pasted_content id="ab12">\nsee <pasted_content id="1">Read the <b>evidence</b></pasted_content>\n</pasted_content id="ab12">',
  ];
  for (const input of inputs) {
    const body = PC.soleBody(input);
    assert.notStrictEqual(body, null, JSON.stringify(input.slice(0, 40)));
    assert.strictEqual(body, PC.unwrap(input));
  }
  // The sample fixture is a paste plus typed text, so it is NOT a sole body.
  assert.strictEqual(PC.soleBody(FIXTURE), null);
  // ... while a lone block's body matches unwrap() there too.
  const lone = '\n\n<pasted_content id="c2f7">\nbody\n</pasted_content id="c2f7">\n';
  assert.strictEqual(PC.soleBody(lone), 'body');
  assert.strictEqual(PC.soleBody(lone), PC.unwrap(lone));
});

test('soleBody at the hostile-input scale stays linear and finds no body', function() {
  const big = '<pasted_content id="abcd">\n'.repeat(20000) + 'x'.repeat(1024 * 1024);
  assert.strictEqual(PC.soleBody(big), null);
});

test('API UMD installs window.PastedContent.soleBody', function() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'pasted-content.js'), 'utf8');
  const win = {};
  new Function('window', 'module', src)(win, undefined);
  assert.strictEqual(typeof win.PastedContent.soleBody, 'function');
  assert.strictEqual(win.PastedContent.soleBody('\n\n' + BLOCK + '\n'), 'X');
});

test('API UMD installs window.PastedContent', function() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'pasted-content.js'), 'utf8');
  const win = {};
  new Function('window', 'module', src)(win, undefined);
  assert.strictEqual(typeof win.PastedContent.segments, 'function');
  assert.deepStrictEqual(
    win.PastedContent.segments('a\n<pasted_content id="ab12">\nX\n</pasted_content id="ab12">'),
    [{ kind: 'typed', text: 'a' }, { kind: 'paste', text: 'X', id: 'ab12' }]
  );
});

function decodeEntities(str) {
  return str.replace(/&(amp|lt|gt|quot|#39);/g, function(_, name) {
    if (name === 'amp') return '&';
    if (name === 'lt') return '<';
    if (name === 'gt') return '>';
    if (name === 'quot') return '"';
    return "'";
  });
}
