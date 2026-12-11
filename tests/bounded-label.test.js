'use strict';

// tools/bounded.js's start/end stderr lines carry a `label=` field. Its default (derived) label
// used to be a bare `command.join(' ').slice(0, 80)` -- an unmarked hard cut that reads like the
// whole command, so a reader can misdiagnose which script ran.
// `boundedLabel` now marks a truncated derived label with
// `…(+N more of M chars)` and collapses whitespace runs so the label is genuinely one line. An
// explicit `--label` stays verbatim, however long, and is never marked.
//
// The count is the point: `N` must be what the label really DROPS (`M` minus the characters it
// keeps). A count derived from the raw overage understates the drop by the marker's own length,
// and a reader who trusts it reconstructs the wrong command -- the same misdiagnosis in reverse.
//
// Pure unit tier: no child_process, no temp dirs -- `tools/bounded.js` needs only local requires and
// node builtins, and the emitted start line comes from its own exported `startLine`, so the line's
// real shape is pinned here rather than rebuilt by hand (see case 5).
const assert = require('node:assert/strict');
const test = require('node:test');

const { parseBoundedArgs, boundedLabel, startLine } = require('../tools/bounded');

const MAX = 80;
const ELLIPSIS = '…';
// The stderr formats, pinned by tests-integration/test-process-launcher.10.test.js:51-52.
const BOUNDED_START_LINE = /^\[bounded\] start label=".*" deadlineMs=(\d+) graceMs=(\d+) pgid=(\d+|null)$/;

function derived(command) {
  const parsed = parseBoundedArgs(['--deadline-ms', '1000', '--', ...command]);
  assert.equal(parsed.error, undefined, `expected a parsed plan, got ${parsed.error}`);
  return parsed.label;
}

// The marker's own claim: "<N> more of <M> chars".
function markerClaim(label) {
  const match = /…\(\+(\d+) more of (\d+) chars\)$/.exec(label);
  assert.ok(match, `a truncated label must end with the marker: ${JSON.stringify(label)}`);
  return { omitted: Number(match[1]), total: Number(match[2]) };
}

// The heart of this file: for a truncated label, the number it prints must equal what it actually
// drops, and its total must equal the real command length.
function assertCountIsHonest(command) {
  const full = command.join(' ').replace(/\s+/g, ' ');
  const label = derived(command);
  const cut = label.indexOf(ELLIPSIS);
  assert.ok(cut > 0, `a truncated label keeps a non-empty prefix and carries the marker: ${label}`);
  const visible = label.slice(0, cut);
  const { omitted, total } = markerClaim(label);
  assert.equal(total, full.length, `the marker must name the real command length: ${label}`);
  assert.equal(omitted, full.length - visible.length, `the marker must name exactly what it drops: ${label}`);
  return { label, visible, omitted };
}

test('case 1: a 101-char command yields a bounded label that names what it drops', () => {
  const command = ['echo', 'a'.repeat(96)];
  const full = command.join(' ');
  assert.ok(full.length > MAX, `fixture must exceed ${MAX} chars, got ${full.length}`);

  const { label, visible, omitted } = assertCountIsHonest(command);
  assert.equal(label.length, MAX, `an over-long label fills exactly ${MAX} chars: ${label}`);
  assert.equal(omitted, full.length - visible.length);
 // ...and, crucially, it is visibly NOT the plain slice (the pre-fix behaviour).
  assert.notEqual(label, full.slice(0, MAX), 'a truncated label must not read like the whole command');
  assert.equal(visible, full.slice(0, visible.length), 'the kept prefix is the head of the command');
});

test('case 1b: an 81-char command (one over the budget) also names the true drop', () => {
  const command = ['x'.repeat(MAX + 1)];
  const { label, visible, omitted } = assertCountIsHonest(command);
  assert.equal(label.length, MAX, `even one char over fills exactly ${MAX} chars: ${label}`);
  assert.equal(omitted, MAX + 1 - visible.length);
});

test('case 1c: a very long (10000-char) command names the true drop too', () => {
  const command = ['x'.repeat(10_000)];
  const { label, visible, omitted } = assertCountIsHonest(command);
  assert.equal(label.length, MAX, `a far-over-budget label still fills exactly ${MAX} chars: ${label}`);
  assert.equal(omitted, 10_000 - visible.length, 'the count must scale with the real drop');
});

test('case 2: a command of exactly the budget is returned verbatim, unmarked', () => {
  const command = ['x'.repeat(MAX)];
  const label = derived(command);
  assert.equal(label, 'x'.repeat(MAX));
  assert.ok(!label.includes(ELLIPSIS), 'no marker at exactly the budget');
  assert.equal(label.length, MAX);
});

test('case 3: an explicit --label is verbatim, however long, and never marked', () => {
  const long = 'L'.repeat(MAX + 40);
  const parsed = parseBoundedArgs(['--deadline-ms', '1000', '--label', long, '--', 'echo', 'hi']);
  assert.equal(parsed.error, undefined);
  assert.equal(parsed.label, long, 'an explicit label must be returned exactly as given');
  assert.ok(!parsed.label.includes(ELLIPSIS), 'an explicit label is never marked');
 // The explicit path is what boundedLabel's own typeof guard does.
  assert.equal(boundedLabel(['echo', 'hi'], long), long);
});

test('case 4: whitespace runs collapse, so the label carries no raw newline', () => {
  const command = ['printf', 'line one\nline two\t\tend'];
  const label = derived(command);
  assert.ok(!label.includes('\n'), `label must not contain a raw newline: ${JSON.stringify(label)}`);
  assert.ok(!label.includes('\t'), 'label must not contain a raw tab');
  assert.ok(!/\s{2,}/.test(label), `whitespace runs must collapse to one space: ${JSON.stringify(label)}`);
  assert.equal(label, 'printf line one line two end');

 // ...and the same holds when the newline pushes an over-long command past the budget.
  const long = derived(['echo', `${'a'.repeat(70)}\n${'b'.repeat(40)}`]);
  assert.ok(!long.includes('\n'), `truncated label must still be one line: ${JSON.stringify(long)}`);
  assert.equal(long.length, MAX);
});

test('case 5: the emitted start line is one line and keeps the pinned grammar', () => {
 // `startLine` is the real producer (tools/bounded.js), so this pins the actual format instead of
 // rebuilding it. A spawned-CLI assertion would push this file into the integration tier; the
 // spawned line is covered end to end by tests-integration/test-process-launcher.10.test.js.
  const parsed = parseBoundedArgs([
    '--deadline-ms', '1500', '--', 'echo', 'second\nargument', 'a'.repeat(96),
  ]);
  assert.equal(parsed.error, undefined);

  const line = startLine({ label: parsed.label, deadlineMs: parsed.deadlineMs, graceMs: parsed.graceMs, pgid: 1234 });
  assert.ok(line.endsWith('\n'), 'the start line is newline-terminated');
  const body = line.slice(0, -1);
  assert.ok(!body.includes('\n'), `the start line is exactly one line: ${JSON.stringify(body)}`);
  assert.match(body, BOUNDED_START_LINE, 'the start line keeps the pinned grammar');
  assert.ok(parsed.label.length <= MAX, 'and its label stays bounded');
 // The raw newline inside the argument cannot break the line: it is collapsed to a space.
  assert.ok(parsed.label.includes('second argument'), `the argument's newline collapses to a space: ${parsed.label}`);
});
