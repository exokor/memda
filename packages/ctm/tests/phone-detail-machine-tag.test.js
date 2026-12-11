'use strict';
// @test-inputs: ../public/m/app.js ../public/m/app.css ../public/m/index.html ../public/m/box-filter.js ../lint/file-size-freeze.json

// Phone session header — the box-name tag.
//
// The open-session header's subtitle row (`#detail-meta-toggle`) shows the agent + path
// (`claude · ~/ws/project/… ▾`). This work puts the box (machine) the session runs on FIRST in that
// row — `[◈ box-a] claude · ~/ws/… ▾` — reusing the chip the session LIST rows already draw
// (`public/m/app.js phoneMachineChip` → `public/m/box-filter.js machineChipHtml`).
//
// What each case pins, and why it is the seam it is:
//   index.html: `#detail-machine` sits BEFORE `#detail-meta` inside `#detail-meta-toggle`, and
//          the machine span carries NO handler/role of its own — the row stays one tap target (the
//          button). The toggle's `aria-label` is untouched (a11y is unchanged).
//   app.css: the ellipsis rule moves off `> span:first-child` (which would now catch the chip)
//          onto `#detail-meta`, so only the path truncates; `#detail-machine` never shrinks
//          (`flex: 0 0 auto` + an 11em cap, not a % of the shrink-to-fit toggle) and `[hidden]` really hides it (byte-identical row on a
//          single-box install).
//   app.js `updateDetailChrome`: the SHIPPED statement is EXECUTED against a fake DOM with the
//          real `phoneMachineChip`, so a comment/text-only edit cannot pass. A remote row → the purple
//          `◈ box-b` chip; the anchor's own row (machineSelf) → the neutral `◈ box-a` chip; a plain
//          local row → `''` AND `hidden = true`.
//   app.js `setDocumentDetailChrome`: the doc viewer clears the tag (`''` + hidden).
//   file-size: `public/m/app.js` is still exactly the froze count — every app.js edit in this
//          work is line-neutral (appended to an existing line, no new line).
//
// Tier: unit. One node:test process, no port, no child process, no db, nothing written outside the
// runner's temp world. Fixture box names are fake (box-a/box-b) — never a real hostname.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { extractFunctionSource, maskStringsAndComments } = require('./helpers/source-slice');

const CTM_DIR = path.join(__dirname, '..');
const M_DIR = path.join(CTM_DIR, 'public', 'm');
const read = (rel) => fs.readFileSync(path.join(CTM_DIR, rel), 'utf8');

const INDEX = read(path.join('public', 'm', 'index.html'));
const CSS = read(path.join('public', 'm', 'app.css'));
const APP = read(path.join('public', 'm', 'app.js'));

/** This machine's own display name (the anchor's self chip). */
const SELF = 'box-a';
/** The one OTHER box registered in these fixtures. */
const BOX = 'box-b';

// ---------------------------------------------------------------------------------------------
// Helpers — enough CSS / statement parsing for flat, hand-written files (no dependency)
// ---------------------------------------------------------------------------------------------

/** Comment bodies blanked, newlines kept, so the walker never parses prose as declarations. */
function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '));
}

/** The declaration text inside `selector { ... }` (top-level rule), or null when absent. */
function ruleBody(css, selector) {
  const text = stripComments(css);
  const needle = `${selector} {`;
  const at = text.indexOf(needle);
  if (at < 0) return null;
  const open = at + needle.length - 1;
  const close = text.indexOf('}', open);
  if (close < 0) return null;
  return text.slice(open + 1, close);
}

/** The `const <name> = $(...); if (<name>) { ... }` statement starting at `marker`, brace-balanced. */
function statementFrom(source, marker) {
  const masked = maskStringsAndComments(source);
  const at = masked.indexOf(marker);
  assert.ok(at >= 0, `app.js: statement "${marker}" exists`);
  let depth = 0;
  let end = -1;
  for (let i = at; i < masked.length; i += 1) {
    const ch = masked[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) { end = i; break; }
    }
  }
  assert.ok(end > at, `app.js: statement "${marker}" is brace-balanced`);
  return source.slice(at, end + 1);
}

/** tools/file-size-lint.js's own lineCount (frozen files are compared with THIS count). */
function lineCount(source) {
  if (!source) return 0;
  const trimmed = source.endsWith('\n') ? source.slice(0, -1) : source;
  if (trimmed === '') return source === '' ? 0 : 1;
  return trimmed.split('\n').length;
}

/**
 * The real `esc` + `phoneMachineFacts` + `phoneMachineChip`, sliced out of the SHIPPED phone app and
 * run with an empty `window` (the same harness tests/machine-chip-self.test.js uses for the list-row
 * chip). `require('../public/m/box-filter')` sets globalThis.CTMBoxFilter exactly as the page does.
 */
function loadPhoneChip() {
  const parts = ['esc', 'phoneMachineFacts', 'phoneMachineChip']
    .map((name) => extractFunctionSource(APP, name).text);
  require('../public/m/box-filter');
  // eslint-disable-next-line no-new-func
  return new Function('window', `${parts.join('\n')}\nreturn phoneMachineChip;`)({});
}

/** Run the shipped `updateDetailChrome` chip statement against a one-element fake DOM. */
function runChipStatement(stmt, card) {
  const el = { innerHTML: null, hidden: null };
  const asked = [];
  const $ = (id) => { asked.push(id); return id === 'detail-machine' ? el : null; };
  // eslint-disable-next-line no-new-func
  new Function('$', 'phoneMachineChip', 'rawCard', stmt)($, loadPhoneChip(), card);
  return { el, asked };
}

// ---------------------------------------------------------------------------------------------
// index.html: the chip is first in the row, decoration only
// ---------------------------------------------------------------------------------------------

function detailToggleMarkup() {
  const match = /<button id="detail-meta-toggle"[\s\S]*?<\/button>/.exec(INDEX);
  assert.ok(match, 'index.html: the #detail-meta-toggle button exists');
  return match[0];
}

test('#detail-machine sits before #detail-meta inside #detail-meta-toggle', () => {
  const markup = detailToggleMarkup();
  const machine = markup.indexOf('<span id="detail-machine"');
  const meta = markup.indexOf('<span id="detail-meta"');
  assert.ok(machine >= 0, 'the #detail-machine span is inside the toggle');
  assert.ok(meta >= 0, 'the #detail-meta span is inside the toggle');
  assert.ok(machine < meta, '#detail-machine renders before #detail-meta');
  assert.match(markup, /<span id="detail-machine" class="detail-machine" hidden><\/span>/,
    'the machine span is empty and hidden in the markup (app.js fills it) and carries the .detail-machine class');
});

test('the row stays one tap target — the chip has no own handler, the aria-label is unchanged', () => {
  const markup = detailToggleMarkup();
  const chip = /<span id="detail-machine"[^>]*>/.exec(markup);
  assert.ok(chip, 'the machine span opening tag exists');
  assert.doesNotMatch(chip[0], /\son[a-z]+=/i, 'no inline handler on the chip');
  assert.doesNotMatch(chip[0], /role=|tabindex=|data-action=/i, 'the chip is not its own control');
  assert.match(markup, /aria-label="Session details: model and actions, collapsed"/,
    'the toggle aria-label is untouched');
});

// ---------------------------------------------------------------------------------------------
// app.css: the ellipsis targets the text, the chip never shrinks
// ---------------------------------------------------------------------------------------------

test('the ellipsis rule targets #detail-meta, not the row\'s first span', () => {
  assert.equal(ruleBody(CSS, '.detail-meta-toggle > span:first-child'), null,
    'no rule may key on the row\'s first span (it would now catch the chip)');
  const meta = ruleBody(CSS, '#detail-meta');
  assert.ok(meta, '#detail-meta has a rule');
  assert.match(meta, /min-width:\s*0/);
  assert.match(meta, /overflow:\s*hidden/);
  assert.match(meta, /text-overflow:\s*ellipsis/);
  assert.match(meta, /white-space:\s*nowrap/);
});

test('#detail-machine never shrinks and hides when empty', () => {
  const machine = ruleBody(CSS, '.detail-machine');
  assert.ok(machine, '.detail-machine has a rule');
  assert.match(machine, /flex:\s*0 0 auto/);
  assert.match(machine, /max-width:\s*11em/);
  assert.match(machine, /display:\s*inline-flex/);

  const hidden = ruleBody(CSS, '.detail-machine[hidden]');
  assert.ok(hidden, '.detail-machine[hidden] has a rule');
  assert.match(hidden, /display:\s*none/);
});

test('(no layout shift): the header chip is a 16px-line pill at/above the 12px phone floor', () => {
  const chip = ruleBody(CSS, '.detail-machine .machine-chip');
  assert.ok(chip, '.detail-machine .machine-chip has a rule');
  assert.match(chip, /max-width:\s*100%/);
  assert.match(chip, /line-height:\s*16px/);
  assert.match(chip, /padding:\s*0 7px/);
  assert.match(chip, /font-weight:\s*600/);
  const size = /font-size:\s*(\d+)px/.exec(chip);
  assert.ok(size, 'the chip pins a px font-size');
  assert.ok(Number(size[1]) >= 12,
    `the phone CSS floor is 12px (bin/mobile-css-floor-lint.js); the header chip reads ${size[1]}px`);
});

test('the self chip is readable in the header; remote/unreachable keep their list colors', () => {
  const self = ruleBody(CSS, '.detail-machine .machine-chip.machine-chip-self');
  assert.ok(self, 'the header self-chip override has a rule');
  assert.match(self, /color:\s*var\(--fg\)/);
  // Remote (purple) and unreachable (yellow dashed) are NOT overridden in the header — the list chip's
  // own rules (`.machine-chip` / `.machine-chip.unreachable`) are the only color sources.
  const unreachable = ruleBody(CSS, '.detail-machine .machine-chip.unreachable');
  assert.ok(unreachable, 'the header trims the bordered pill so the header does not grow 1 px');
  assert.doesNotMatch(unreachable, /color|background|border/,
    'the unreachable state keeps the list chip colors (yellow dashed); the header only trims line-height');
  assert.match(unreachable, /line-height:\s*14px/);
});

// ---------------------------------------------------------------------------------------------
// app.js: the shipped statements, executed
// ---------------------------------------------------------------------------------------------

test('updateDetailChrome fills #detail-machine from phoneMachineChip(rawCard) and toggles hidden', () => {
  const fn = extractFunctionSource(APP, 'updateDetailChrome').text;
  const stmt = statementFrom(fn, 'const detailMachine');
  assert.match(stmt, /\$\('detail-machine'\)/, 'the statement reads #detail-machine');
  assert.match(stmt, /phoneMachineChip\(rawCard\)/, 'the facts come from the function argument (rawCard)');

  const remote = runChipStatement(stmt, { id: 'box-sess-1', machine: BOX, machineName: BOX, machineHealth: 'reachable' });
  assert.deepEqual(remote.asked, ['detail-machine']);
  assert.equal(remote.el.hidden, false);
  assert.match(remote.el.innerHTML, /class="machine-chip"/);
  assert.match(remote.el.innerHTML, /◈ box-b/);

  const self = runChipStatement(stmt, { id: 'local-1', machine: '', machineName: SELF, machineSelf: true });
  assert.equal(self.el.hidden, false);
  assert.match(self.el.innerHTML, /class="machine-chip machine-chip-self"/);
  assert.match(self.el.innerHTML, /◈ box-a/);

  const unreachable = runChipStatement(stmt, { id: 'box-sess-2', machine: BOX, machineName: BOX, machineHealth: 'unreachable' });
  assert.equal(unreachable.el.hidden, false);
  assert.match(unreachable.el.innerHTML, /class="machine-chip unreachable"/);
  assert.match(unreachable.el.innerHTML, /⚠ box-b/);

  // (single-box install): a plain local row draws NOTHING and the span stays hidden — the row is
  // byte-identical to its pre-tag render.
  const local = runChipStatement(stmt, { id: 'local-2', title: 'anchor row' });
  assert.equal(local.el.innerHTML, '');
  assert.equal(local.el.hidden, true);
});

test('setDocumentDetailChrome clears the tag (empty + hidden)', () => {
  const fn = extractFunctionSource(APP, 'setDocumentDetailChrome').text;
  const stmt = statementFrom(fn, 'const dm');
  assert.match(stmt, /\$\('detail-machine'\)/);

  const el = { innerHTML: '<span class="machine-chip">◈ box-b</span>', hidden: false };
  // eslint-disable-next-line no-new-func
  new Function('$', stmt)((id) => (id === 'detail-machine' ? el : null));
  assert.equal(el.innerHTML, '');
  assert.equal(el.hidden, true);
});

// The freeze entry is a ceiling, not a pin: later work that shrinks app.js must not turn this red
// (fix-request  0000000000000000 — an exact-equality pin failed once app.js dropped below 14842).
test('public/m/app.js never exceeds its frozen line ceiling (every edit is line-neutral)', () => {
  const freeze = JSON.parse(read(path.join('lint', 'file-size-freeze.json')));
  const frozen = freeze.files['public/m/app.js'];
  assert.ok(Number.isInteger(frozen), 'lint/file-size-freeze.json carries the app.js ceiling');
  const lines = lineCount(APP);
  assert.ok(lines <= frozen,
    `public/m/app.js must stay at or under ${frozen} lines (this work appends to existing lines); it has ${lines}`);
});
