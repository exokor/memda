'use strict';
// The phone
// program-group LAYOUT. Three claims, all static and cheap — no browser, no server:
//
//   The group HEADER (`.phone-program-summary`: the ◆ glyph + label) starts at the same x as
//         `.section-title` and the rows. The summary sits inside `.section-rows` (margin-inline:
//         -16px), so its inline padding is what puts its text back on the page gutter: it must equal
//         `.session-row`'s inline padding at every breakpoint (base 16, 720-899 20, 900+ 18).
//   An OPEN group's member rows indent 12px more than a non-member row, and the row that
//         FOLLOWS a group carries the strong line — the visible group end. (The desktop twin is
//         `public/css/app.css` `.recent-program[open] > .recent-item { margin-left: 10px }`, which the
//         phone half used to omit.)
//   A PINNED card that carries a program follows the SAME collapse-store rule as every other
//         phone group: it is collapsed unless `expandedProgramIds` names the program.
//         A later change retired the `alwaysOpen` rule, so a pinned group starts collapsed.
//
// The old rule read `.phone-program-summary { padding: 8px 0 }` at x=0 while titles/rows sat at x=16/18 —
// this spec fails on exactly that defect.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const renderer = require('../public/js/core/program-group-render.js');

const APP_CSS_PATH = path.join(__dirname, '..', 'public', 'm', 'app.css');
const APP_JS_PATH = path.join(__dirname, '..', 'public', 'm', 'app.js');
const CSS = fs.readFileSync(APP_CSS_PATH, 'utf8');
const APP_SOURCE = fs.readFileSync(APP_JS_PATH, 'utf8');

// The three breakpoints the phone shell sets a row gutter in (public/m/app.css): base, the 720-899
// tablet-landscape band, and the 900+ tablet band.
const BASE = '';
const MQ_720 = '(min-width: 720px) and (max-width: 899.98px)';
const MQ_900 = '(min-width: 900px) and (min-height: 650px)';

// Comment bodies are blanked (newlines kept) so the walker never parses prose as declarations.
function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '));
}

/**
 * Every declaration in `css` with the selector of its innermost block and the `@media` context it
 * lives in ('' at the top level). Enough of a parser for this file's flat, hand-written CSS — the
 * same shape as bin/mobile-css-floor-lint.js's walker, plus the media context that walker drops.
 */
function declarations(css) {
  const text = stripComments(css);
  const out = [];
  const stack = [];
  let buffer = '';
  let line = 1;
  let bufferLine = 1;
  const noteStart = (ch) => { if (!buffer.trim() && !/\s/.test(ch)) bufferLine = line; };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '{') {
      const header = buffer.trim();
      stack.push({ header, isAt: header.startsWith('@') });
      buffer = '';
    } else if (ch === '}' || ch === ';') {
      const colon = buffer.indexOf(':');
      const innermost = stack.length ? stack[stack.length - 1].header : '';
      if (colon > 0 && stack.length && !innermost.startsWith('@')) {
        out.push({
          media: stack.filter((block) => block.isAt).map((block) => block.header.replace(/^@\w+/, '').trim()).join(' and '),
          selector: innermost,
          prop: buffer.slice(0, colon).trim().toLowerCase(),
          value: buffer.slice(colon + 1).trim(),
          line: bufferLine,
        });
      }
      buffer = '';
      if (ch === '}') stack.pop();
    } else {
      noteStart(ch);
      buffer += ch;
    }
    if (ch === '\n') line += 1;
  }
  return out;
}

const DECLARATIONS = declarations(CSS);

/** The declarations of the rule whose selector list names `compound` as one entry VERBATIM. */
function ruleDeclarations(selector, media = null) {
  return DECLARATIONS.filter((d) => (media === null || d.media === media)
    && d.selector.split(',').map((part) => part.trim()).includes(selector));
}

/** The last declaration of that rule for one property, or null. */
function lastDeclaration(selector, prop, media = null) {
  const matches = ruleDeclarations(selector, media).filter((d) => d.prop === prop);
  return matches.length ? matches[matches.length - 1] : null;
}

/** The media contexts this stylesheet actually uses. */
function mediaContexts() {
  return Array.from(new Set(DECLARATIONS.map((d) => d.media))).filter(Boolean);
}

// The px number in a plain `Npx` value, or null (calc()/var()/clamp() are never guessed).
function px(value) {
  const match = /^(-?\d*\.?\d+)px$/.exec(String(value || '').trim());
  return match ? Number(match[1]) : null;
}

/** A px value, accepting the bare `0` CSS allows for zero (`.phone-program-summary { min-width: 0 }`). */
function cssPx(value) {
  const text = String(value == null ? '' : value).trim();
  return text === '0' ? 0 : px(text);
}

/** The px number of a rule's `min-width`, or null when the rule does not set one (or is not plain px). */
function minWidthPx(selector, media = null) {
  const d = lastDeclaration(selector, 'min-width', media);
  return d ? cssPx(d.value) : null;
}

// `padding: 13px 16px` / `padding: 14px 18px` -> {left, right}; also folds padding-inline and
// padding-left/right declarations that came earlier in the same rule.
function inlinePaddingOf(selector, media = null) {
  const out = { left: null, right: null };
  for (const d of ruleDeclarations(selector, media)) {
    if (d.prop === 'padding-left') out.left = px(d.value);
    else if (d.prop === 'padding-right') out.right = px(d.value);
    else if (d.prop === 'padding-inline') { out.left = px(d.value); out.right = px(d.value); }
    else if (d.prop === 'padding') {
      const parts = d.value.split(/\s+/);
      if (parts.length === 1) { out.left = px(parts[0]); out.right = px(parts[0]); }
      else if (parts.length === 2) { out.left = px(parts[1]); out.right = px(parts[1]); }
      else if (parts.length === 3) { out.left = px(parts[1]); out.right = px(parts[1]); }
      else if (parts.length === 4) { out.left = px(parts[3]); out.right = px(parts[1]); }
    }
  }
  return out;
}

test('the program header aligns with the section title at every breakpoint', () => {
  // The section TITLE's x is its own padding + its block's padding-inline (the summary sits in
  // `.section-rows`, which cancels the block's inline padding with a negative margin).
  for (const media of [BASE, MQ_720, MQ_900]) {
    const block = inlinePaddingOf('.section-block', media);
    assert.equal(block.left, block.right, `${media || 'base'}: the section block is symmetric`);
    const summary = inlinePaddingOf('.phone-program-summary', media);
    assert.notEqual(summary.left, null, `${media || 'base'}: .phone-program-summary carries an inline padding`);
    assert.equal(summary.left, block.left, `${media || 'base'}: header ◆ x == .section-title x`);
    assert.equal(summary.right, summary.left, `${media || 'base'}: the header's gutters are symmetric`);
  }
  // The exact values the stylesheet must carry, so a rewrite of the block above cannot quietly agree with itself.
  assert.equal(inlinePaddingOf('.phone-program-summary', BASE).left, 16);
  assert.equal(inlinePaddingOf('.phone-program-summary', MQ_900).left, 18);
});

test('the header gutter equals the ROW gutter in every media context the file defines', () => {
  // Not just the three breakpoints above: whatever contexts exist, a row and the group header that
  // sits above it must start at the same x. The same rule extends to the USER-GROUP header
  // (`.phone-group-summary`), which sits in the same `.section-rows` wrapper and had the identical
  // `padding: 8px 0` defect.
  const contexts = ['', ...mediaContexts()];
  const headers = ['.phone-program-summary', '.phone-group-summary'];
  let checked = 0;
  for (const media of contexts) {
    const row = inlinePaddingOf('.session-row', media);
    if (row.left === null) continue;
    checked += 1;
    for (const selector of headers) {
      const summary = inlinePaddingOf(selector, media);
      assert.equal(summary.left, row.left,
        `${media || 'base'}: ${selector} inline padding ${summary.left} != .session-row ${row.left}`);
    }
  }
  assert.ok(checked >= 3, `expected at least three row gutters, saw ${checked}`);
});

test('the user-group header gutters match the program header, and its block padding stays 8px', () => {
  // `.phone-group-summary` must carry the SAME inline padding as `.session-row` and
  // `.phone-program-summary` at base / 720-899 / 900+, and its block padding must stay 8px (a rule that
  // keeps the group header's vertical rhythm unchanged).
  for (const media of [BASE, MQ_720, MQ_900]) {
    const row = inlinePaddingOf('.session-row', media);
    const program = inlinePaddingOf('.phone-program-summary', media);
    const group = inlinePaddingOf('.phone-group-summary', media);
    assert.notEqual(group.left, null, `${media || 'base'}: .phone-group-summary carries an inline padding`);
    assert.equal(group.left, row.left,
      `${media || 'base'}: .phone-group-summary inline padding ${group.left} != .session-row ${row.left}`);
    assert.equal(group.left, program.left,
      `${media || 'base'}: .phone-group-summary inline padding ${group.left} != .phone-program-summary ${program.left}`);
    assert.equal(group.right, group.left, `${media || 'base'}: the group header's gutters are symmetric`);
  }
  // Block padding is 8px at every breakpoint, and no override changes it (a `padding` shorthand or a
  // padding-top/bottom declaration in any media block would).
  for (const media of ['', ...mediaContexts()]) {
    const decls = ruleDeclarations('.phone-group-summary', media);
    const padding = decls.filter((d) => d.prop === 'padding');
    for (const d of padding) {
      const block = px(d.value.split(/\s+/)[0]);
      assert.equal(block, 8, `${media || 'base'}: .phone-group-summary block padding ${block}px != 8px`);
    }
    for (const prop of ['padding-top', 'padding-bottom', 'padding-block']) {
      const override = lastDeclaration('.phone-group-summary', prop, media);
      assert.equal(override, null, `${media || 'base'}: .phone-group-summary must not set ${prop}`);
    }
  }
});

test('an OPEN group indents its member rows 12px past a non-member row, at every breakpoint', () => {
  for (const media of [BASE, MQ_720, MQ_900]) {
    const rowLeft = inlinePaddingOf('.session-row', media).left;
    const member = lastDeclaration('.phone-program[open] > .session-row', 'padding-left', media);
    assert.ok(member, `${media || 'base'}: .phone-program[open] > .session-row { padding-left } exists`);
    assert.equal(px(member.value), rowLeft + 12,
      `${media || 'base'}: a member row indents 12px more than a non-member (${rowLeft} + 12)`);
    // ... and it is ONLY the left edge: the group's vertical rhythm and right edge are the row's own.
    const rule = ruleDeclarations('.phone-program[open] > .session-row', media);
    assert.deepEqual(rule.map((d) => d.prop), ['padding-left'],
      `${media || 'base'}: the member rule touches padding-left alone`);
  }
});

test('the row after a group carries the STRONG line — a visible group end', () => {
  const end = ruleDeclarations('.phone-program + .session-row');
  assert.equal(end.length, 1, 'exactly one group-end rule');
  assert.equal(end[0].prop, 'border-top');
  assert.match(end[0].value, /^1px solid var\(--line-strong\)$/,
    'the group end uses the strong line variable, not a hand-mixed colour');
  // `--line-strong` is a real variable of this stylesheet (both themes), and the plain row is weaker.
  const strong = ruleDeclarations(':root').filter((d) => d.prop === '--line-strong' && d.value);
  assert.ok(strong.length >= 1, '--line-strong is defined on :root');
  const plainRow = lastDeclaration('.session-row', 'border-top');
  assert.match(plainRow.value, /var\(--line\)/, 'a plain row keeps the ordinary line');
  assert.notEqual(end[0].value, plainRow.value, 'the group end is visibly different from a plain row');
});

// A COLLAPSED program's EM row (or its door) is drawn AFTER the `<details>`, in `.phone-program-em-outside`
// (program-group-render.js). It must indent exactly like an OPEN group's member row at every
// breakpoint, and the strong group-end line belongs on whatever follows the WHOLE block — never between
// the head and its own EM.

test('the collapsed EM wrapper indents like a member row, at every breakpoint', () => {
  for (const media of [BASE, MQ_720, MQ_900]) {
    const openMember = lastDeclaration('.phone-program[open] > .session-row', 'padding-left', media);
    const outside = lastDeclaration('.phone-program-em-outside > .session-row', 'padding-left', media);
    assert.ok(openMember, `${media || 'base'}: the open-member rule exists`);
    assert.ok(outside, `${media || 'base'}: .phone-program-em-outside > .session-row carries a padding-left`);
    assert.equal(px(outside.value), px(openMember.value),
      `${media || 'base'}: the collapsed EM wrapper indents like an open member row`);
  }
  // The three values the loops must produce, so a rewrite of the loops above cannot quietly agree with itself.
  assert.equal(px(lastDeclaration('.phone-program-em-outside > .session-row', 'padding-left', BASE).value), 28);
  assert.equal(px(lastDeclaration('.phone-program-em-outside > .session-row', 'padding-left', MQ_720).value), 32);
  assert.equal(px(lastDeclaration('.phone-program-em-outside > .session-row', 'padding-left', MQ_900).value), 30);
});

test('the strong group-end line follows the wrapper, not the head', () => {
  // Both "the row after a program" rules carry the same strong line: a bare non-member row after a
  // group, and a non-member row after a collapsed group's EM wrapper.
  for (const selector of ['.phone-program + .session-row', '.phone-program-em-outside + .session-row']) {
    const end = ruleDeclarations(selector);
    assert.equal(end.length, 1, `${selector}: exactly one rule`);
    assert.equal(end[0].prop, 'border-top', `${selector}: the rule sets border-top`);
    assert.match(end[0].value, /^1px solid var\(--line-strong\)$/, `${selector}: uses the strong line`);
  }
  // Nothing puts that strong line BETWEEN a collapsed head and its own EM wrapper.
  assert.equal(ruleDeclarations('.phone-program + .phone-program-em-outside').length, 0,
    'no strong line between a collapsed head and its own EM wrapper');
});

// --- A pinned card with a program renders visibly -----------------------------------------

const esc = (value) => String(value == null ? '' : value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const phoneCard = (id, program) => ({ id, agentRole: '', parentId: '', program: program || null });
const phoneUnit = (card, role) => `<div data-row="${card.id}" data-role="${role == null ? '' : role}"></div>`;

test('a pinned program group is collapsed unless the collapse store names the program', () => {
  const cards = [phoneCard('sa', { id: 'sa-program', label: 'Super agent', role: 'em' })];
  const closed = renderer.phoneProgramRowsHtml(cards, {
    itemHtml: phoneUnit, escHtml: esc, expandedProgramIds: new Set(), bucket: 'pinned',
  });
  assert.equal(closed.length, 1);
  assert.match(closed[0], /^<details class="phone-program" data-program-id="sa-program"/);
  assert.doesNotMatch(closed[0], / open>/, 'a pinned group starts collapsed');
  assert.match(closed[0], /data-row="sa"/, 'its card is inside the group markup');

  // The store opened the program, so the same pinned bucket draws it open.
  const opened = renderer.phoneProgramRowsHtml(cards, {
    itemHtml: phoneUnit, escHtml: esc, expandedProgramIds: new Set(['sa-program']), bucket: 'pinned',
  });
  assert.match(opened[0], / open>/, 'the store opened it, so the pinned group is open');
});

test('app.js passes alwaysOpen at NO call site', () => {
  const pinnedLines = APP_SOURCE.split('\n').filter((line) => /const pinnedRows = /.test(line));
  assert.equal(pinnedLines.length, 2, 'Home and the Agents tab each render a Pinned section');
  for (const line of pinnedLines) {
    assert.doesNotMatch(line, /alwaysOpen/, 'a pinned group is no longer forced open');
    assert.match(line, /expandedProgramIds: openProgramIds/, 'the collapse store is the only rule');
  }
  // The BUCKET rows (non-pinned) must keep the collapse store as the only rule. Three sites as of the
  // merge with main's layer: Home's per-bucket renderer, the Agents tab's flat list, and the
  // inactive section (main's all-inactive group head) -- none of them may pin a group open.
  const bucketLines = APP_SOURCE.split('\n').filter((line) => /^\s*const (rows|rowsFor) = .*phoneProgramRowsHtml/.test(line));
  assert.equal(bucketLines.length, 3, 'Home, the Agents tab and the inactive section each render bucket rows');
  for (const line of bucketLines) {
    assert.doesNotMatch(line, /alwaysOpen/,
      'a group opens only when the user opened it (public/m/program-collapse.js)');
  }
  // And nowhere else either: the option is retired, so no line of app.js names it.
  assert.doesNotMatch(APP_SOURCE, /alwaysOpen/, 'app.js passes alwaysOpen at no call site');
});

// --- layout: the collapsed head's rollup chip fits the phone ----------------------------------
//
// An earlier change gave the collapsed program head
// a WHOLE-PROGRAM rollup chip: `<span class="state-chip verdict <cls> program-rollup phone-program-status"
// title="Program: 1 needs you · 1 blocked · 1 ready · 1 running">1 needs you · 1 blocked · 1 ready ·
// 1 running</span>` (public/js/core/program-group-render.js:775 — worst state first).
//
// The dev screenshots show what that sentence does to the head at 390px:
//
//     ◆ 1 [chip running off the right edge]
//
// `.phone-program-summary` is a flex row (app.css:9087); `.state-chip` sets `white-space: nowrap`
// (:324), so the chip's min-CONTENT size is the entire sentence; and with no `min-width` of its own a
// flex item's automatic minimum is exactly that min-content size — so the chip CANNOT shrink and the
// label (`.program-sep-label`, `min-width: 0`) collapses to zero width to pay for it. The fix is one
// rule scoped to the chip (let it shrink below its text and ellipsize) plus a floor under the label, so
// a squashed head still shows the program's first characters.
//
// These assertions are the static half of the layout contract; the numbers (the label's real bounding width,
// the chip's right edge, the summary's own scrollWidth) are the browser half, measured on the real
// stylesheet at 390px and 320px in the evidence pass.

const CHIP = '.phone-program-summary .phone-program-status';
const LABEL = '.phone-program-summary .program-sep-label';

/** The flex shorthand of a rule, resolved to its three longhands (a flex item's initial `1 1 auto`). */
function flexOf(selector, media = null) {
  const initial = { grow: 1, shrink: 1, basis: 'auto' };
  const shorthand = lastDeclaration(selector, 'flex', media);
  const fromLonghands = () => {
    const out = { ...initial };
    const grow = lastDeclaration(selector, 'flex-grow', media);
    const shrink = lastDeclaration(selector, 'flex-shrink', media);
    const basis = lastDeclaration(selector, 'flex-basis', media);
    if (grow) out.grow = Number(grow.value);
    if (shrink) out.shrink = Number(shrink.value);
    if (basis) out.basis = basis.value;
    return out;
  };
  if (!shorthand) return fromLonghands();
  const value = String(shorthand.value).trim();
  if (value === 'none') return { grow: 0, shrink: 0, basis: 'auto' };
  if (value === 'auto') return { grow: 1, shrink: 1, basis: 'auto' };
  if (value === 'initial') return { ...initial };
  const parts = value.split(/\s+/);
  if (parts.length === 1) return { grow: Number(parts[0]), shrink: 1, basis: '0%' };
  return {
    grow: Number(parts[0]),
    shrink: parts.length > 1 ? Number(parts[1]) : 1,
    basis: parts.length > 2 ? parts[2] : '0%',
  };
}

test('layout: the rollup chip may shrink below its sentence and ellipsize, never overflow the head', () => {
  const flex = flexOf(CHIP);
  assert.equal(flex.grow, 0, 'the chip never grows past its own text — the label and the count own the slack');
  assert.equal(flex.shrink, 1, 'the chip is what gives way when the head runs out of room at 390px');
  assert.equal(flex.basis, 'auto', 'its base size is its text, so a short rollup is never padded wider');
  assert.equal(minWidthPx(CHIP), 0, 'min-width:0 lifts the flex default (auto = the whole sentence as a floor)');
  assert.equal(lastDeclaration(CHIP, 'overflow').value, 'hidden', 'the clipped tail is hidden, never spilling');
  assert.equal(lastDeclaration(CHIP, 'white-space').value, 'nowrap', 'the chip stays one line (it is a pill)');
  assert.equal(lastDeclaration(CHIP, 'text-overflow').value, 'ellipsis', 'the cut is marked with an ellipsis');
});

test('layout: the label keeps a readable floor — about six uppercase characters', () => {
  // The label is 12px/900 uppercase with 0.4px letter-spacing (`.program-sep-label`, app.css:9134), so
  // six characters need roughly 6 × (12px × ~0.72em + 0.4px) ≈ 54px. 56px keeps six whole characters
  // plus a little slack inside the 320px head (320 − 32px gutters = 288px of content, of which the
  // glyph + gaps + count take ~68px), and it cannot itself force the head to overflow.
  assert.equal(minWidthPx(LABEL), 56, `${LABEL} reserves ~6 uppercase characters (56px)`);
  assert.equal(flexOf('.program-sep-label').shrink, 1, 'the label still yields the rest of its width to the chip');
  assert.equal(lastDeclaration('.program-sep-label', 'overflow').value, 'hidden', 'and its own overflow keeps its ellipsis');
});

test('layout: both rules are top-level and scoped — no media block and no bare class re-opens the defect', () => {
  // One rule each, at the top level: the defect is width-independent, so a media band must not be the
  // only place the fix lives (a 390px phone never matches the 720/900px bands).
  for (const selector of [CHIP, LABEL]) {
    const rules = DECLARATIONS.filter((d) => d.selector === selector);
    assert.ok(rules.length > 0, `${selector} is styled`);
    assert.deepEqual(Array.from(new Set(rules.map((d) => d.media))), [''],
      `${selector} is declared once at the top level, not inside a media block`);
  }
  // Nothing anywhere else in the stylesheet relaxes them: no other block sets the chip's min-width to
  // something wider than 0, or the label's to something narrower than 56px.
  for (const d of DECLARATIONS) {
    if (d.prop !== 'min-width') continue;
    if (d.selector === CHIP) assert.equal(cssPx(d.value), 0, `app.css:${d.line}: the chip floor stays 0`);
    if (d.selector === LABEL) assert.equal(cssPx(d.value), 56, `app.css:${d.line}: the label floor stays 56px`);
  }
});
