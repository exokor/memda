'use strict';
// @test-inputs: ../public/m/app.css ../public/css/memda.css
// The phone Memda tab's
// proven CSS defects. The phone mounts the shared Memda shell (public/js/memda/shell.js, root
// `.memda-shell-root`) inside #memda-content, styles it with public/css/memda.css, then overrides it
// with public/m/app.css. Every claim here is STATIC — no browser, no server — and reads the two
// stylesheets directly.
//
//   *   a shell nav `:hover` fill must be pointer-only: inside `@media (hover: hover)`, so a tapped
//       tab on a touch screen does not stay painted after the tap.
//   *   the phone nav button clears the tap highlight.
//   *   the phone strip rules reach the shell ROOT's own `.memda-subnav` (public/js/memda/shell.js),
//       NOT the INNER strip a grouped view renders in its body (Memory's
//       `md-memory-tabs memda-subnav memda-subnav--inner`, public/js/memda/views/memory.js).
//   *   `#view-memda.mobile-view` subtracts the app topbar and BOTH safe-area insets (`.app-main`
//       already removes the bottom one, so the tab was ~34 px too tall on a notched phone).
//   *   four sub-12 px labels get a 12 px phone override under #memda-content (desktop unchanged).
//   *   the old chat CSS is gone, including the 34 px `.memda-avatar` rule that leaked
//       onto the shared conversation's 16 px avatar <img class="memda-avatar">.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const APP_CSS_PATH = path.join(__dirname, '..', 'public', 'm', 'app.css');
const MEMDA_CSS_PATH = path.join(__dirname, '..', 'public', 'css', 'memda.css');

const RAW_APP_CSS = fs.readFileSync(APP_CSS_PATH, 'utf8');
const RAW_MEMDA_CSS = fs.readFileSync(MEMDA_CSS_PATH, 'utf8');

// Comment bodies are blanked (newlines kept) so the walker never parses prose as declarations, and
// the "is this selector present" checks never match a mention inside a comment.
function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '));
}

const APP_CSS = stripComments(RAW_APP_CSS);
const MEMDA_CSS = stripComments(RAW_MEMDA_CSS);

/**
 * Every non-at rule in `css`, in source order: its selector list, the `@media` context it lives in
 * ('' at the top level), and its declaration body. Enough of a parser for these flat, hand-written
 * stylesheets (the same brace walker phone-program-layout-css.test.js uses).
 */
function rules(css) {
  const text = stripComments(css);
  const out = [];
  const stack = [];
  let buffer = '';
  let bufferStart = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '{') {
      const header = buffer.trim();
      stack.push({
        header,
        isAt: header.startsWith('@'),
        bodyStart: i + 1,
      });
      buffer = '';
      bufferStart = i + 1;
    } else if (ch === '}' || ch === ';') {
      if (ch === '}' && stack.length) {
        const popped = stack.pop();
        if (!popped.isAt) {
          out.push({
            selector: popped.header,
            media: stack.filter((block) => block.isAt)
              .map((block) => block.header.replace(/^@\w+/, '').trim()).join(' and '),
            body: text.slice(popped.bodyStart, i),
          });
        }
      }
      buffer = '';
      bufferStart = i + 1;
    } else {
      buffer += ch;
    }
    void bufferStart;
  }
  return out;
}

const APP_RULES = rules(RAW_APP_CSS);
const MEMDA_RULES = rules(RAW_MEMDA_CSS);

// The rule whose selector list names `compound` as one entry VERBATIM.
function rulesFor(cssRules, compound) {
  return cssRules.filter((rule) => rule.selector.split(',').map((part) => part.trim()).includes(compound));
}

// True when any rule's selector LIST (split on commas) contains `compound` exactly, i.e. the compound
// opens a rule on its own (optionally with siblings), never as a prefix of a longer selector.
function hasRuleFor(cssRules, compound) {
  return rulesFor(cssRules, compound).length > 0;
}

const escapeRe = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// `token` (`.cls` / `#id`) appears as the START of a selector entry in the stylesheet text.
function mentionsSelector(css, token) {
  const re = new RegExp(`(?:^|[,{}])\\s*${escapeRe(token)}(?![\\w-])`, 'm');
  return re.test(css);
}

// The first declaration of property `prop` inside a body, or null.
function decl(body, prop) {
  const re = new RegExp(`(?:^|;)\\s*${escapeRe(prop)}\\s*:\\s*([^;]+)`, 'm');
  const match = re.exec(body);
  return match ? match[1].trim() : null;
}

// --- Shell nav :hover is pointer-only -------------------------------------------------------

test('every shell nav :hover rule sits inside @media (hover: hover)', () => {
  const hovers = MEMDA_RULES.filter((rule) => /\.memda-subnav-btn[^,{]*:hover/.test(rule.selector));
  assert.ok(hovers.length >= 1, 'memda.css declares at least one .memda-subnav-btn:hover rule');
  for (const rule of hovers) {
    assert.equal(rule.media, '(hover: hover)',
      `${rule.selector} must be wrapped in @media (hover: hover), found media="${rule.media}"`);
  }
  // A tapped tab stays painted (memda.css:18).
  const base = rulesFor(MEMDA_RULES, '.memda-subnav-btn:hover');
  assert.equal(base.length, 1, 'exactly one base .memda-subnav-btn:hover rule');
  assert.match(base[0].selector, /^\.memda-subnav-btn:hover$/);
});

test('no shell nav :hover rule escapes the pointer media query', () => {
  // Any `.memda-subnav-btn...:hover` at the TOP level would repaint on a tap.
  const loose = MEMDA_RULES.filter((rule) => rule.media === ''
    && /\.memda-subnav-btn[^,{]*:hover/.test(rule.selector));
  assert.equal(loose.length, 0,
    `un-gated shell nav hover rule(s): ${loose.map((r) => r.selector).join(', ')}`);
});

// --- Tap highlight cleared on the phone nav button ------------------------------------------

test('the phone nav button clears the tap highlight', () => {
  const sel = '#memda-content .memda-shell-root > .memda-subnav > .memda-subnav-btn';
  const found = rulesFor(APP_RULES, sel);
  assert.equal(found.length, 1, `app.css declares ${sel}`);
  assert.equal(decl(found[0].body, '-webkit-tap-highlight-color'), 'transparent');
});

// --- The phone strip reaches the shell root's own subnav, never an inner strip ---------------

test('the phone strip rules are root-scoped, not bare #memda-content .memda-subnav*', () => {
  for (const bare of ['#memda-content .memda-subnav', '#memda-content .memda-subnav-btn']) {
    assert.ok(!mentionsSelector(APP_CSS, bare),
      `a bare \`${bare}\` would also match an inner strip (Memory's md-memory-tabs memda-subnav--inner)`);
  }
  assert.doesNotMatch(APP_CSS, /#memda-content\s+\.memda-subnav::-webkit-scrollbar/,
    'the scrollbar rule must be root-scoped too');
  // ... and the root-scoped forms DO exist.
  assert.ok(hasRuleFor(APP_RULES, '#memda-content .memda-shell-root > .memda-subnav'),
    'the strip rule targets the shell root child');
  assert.ok(hasRuleFor(APP_RULES, '#memda-content .memda-shell-root > .memda-subnav > .memda-subnav-btn'),
    'the button rule targets the shell root child');
  const scrollbar = APP_RULES.filter((rule) => rule.selector === '#memda-content .memda-shell-root > .memda-subnav::-webkit-scrollbar');
  assert.equal(scrollbar.length, 1, 'the scrollbar rule is root-scoped');
  assert.equal(decl(scrollbar[0].body, 'display'), 'none');
});

// --- The tab height subtracts the topbar and both safe-area insets ---------------------------

test('#view-memda.mobile-view height subtracts the topbar and both safe-area insets', () => {
  const expected = 'calc(100dvh - var(--nav-h) - var(--app-topbar-h) - env(safe-area-inset-top) - env(safe-area-inset-bottom))';
  const rule = rulesFor(APP_RULES, '#view-memda.mobile-view');
  assert.equal(rule.length, 1, '#view-memda.mobile-view rule exists');
  const body = rule[0].body;
  assert.equal(decl(body, 'height'), expected, 'height expression matches the expected value');
  assert.equal(decl(body, 'min-height'), expected, 'min-height matches height (else the taller one wins)');
  assert.match(body, /env\(safe-area-inset-bottom\)/, 'subtracts the bottom inset');
  assert.match(body, /var\(--app-topbar-h\)/, 'uses --app-topbar-h');
});

test('--app-topbar-h is a real variable of the phone sheet', () => {
  assert.match(APP_CSS, /--app-topbar-h:\s*\d+px/, '--app-topbar-h is defined in app.css');
});

// --- Sub-12px labels get a 12px phone override ----------------------------------------------

test('the four sub-12px labels get a 12px override under #memda-content', () => {
  const classes = ['md-chat-kind', 'memda-chat-msg-role', 'md-chat-group-head', 'md-model-badge'];
  for (const cls of classes) {
    const selector = `#memda-content .${cls}`;
    const rule = rulesFor(APP_RULES, selector);
    assert.equal(rule.length, 1, `${selector} is declared exactly once in app.css`);
    assert.equal(decl(rule[0].body, 'font-size'), '12px', `${selector} sets font-size: 12px`);
  }
  // And the desktop sheet is untouched: memda.css keeps its own (10/11 px) sizes.
  const badge = rulesFor(MEMDA_RULES, '.md-model-badge');
  assert.equal(decl(badge[0].body, 'font-size'), '11px', 'the shared sheet keeps .md-model-badge at 11px');
});

// --- The old chat CSS is gone ----------------------------------------------------

test('no .memda-avatar rule with 34px in app.css', () => {
  assert.equal(hasRuleFor(APP_RULES, '.memda-avatar'), false,
    'app.css must not carry any .memda-avatar rule (it forced the shared 16px avatar to 34px)');
  assert.doesNotMatch(APP_CSS, /\.memda-avatar[^{]*\{[^}]*34px/,
    'no 34px reference tied to .memda-avatar');
});

test('every dead selector is absent from app.css', () => {
  const dead = [
    'memda-chat-shell',
    'memda-chat-context',
    'memda-context-main',
    'memda-context-actions',
    'memda-context-copy',
    'memda-title-line',
    'memda-session-picker-label',
    'memda-chat-composer',
    'memda-composer-tools',
    'memda-tool-btn',
    'memda-empty-chat',
    'memda-empty-icon',
    'memda-empty-actions',
    'memda-empty-note',
  ];
  for (const cls of dead) {
    assert.doesNotMatch(APP_CSS, new RegExp(`\\.${escapeRe(cls)}(?![\\w-])`), `.${cls} is deleted from app.css`);
  }
  // The two scoped rules whose ANCESTOR is the dead one.
  assert.doesNotMatch(APP_CSS, /\.memda-context-actions\s+\.row-action/, '.memda-context-actions .row-action deleted');
  assert.doesNotMatch(APP_CSS, /\.memda-chat-composer\s+\.composer-clear/, '.memda-chat-composer .composer-clear deleted');
});

test('the live neighbours are KEPT (no over-deletion)', () => {
  for (const kept of ['memda-activity-row', 'memda-activity-dot', 'memda-activity-copy']) {
    assert.ok(hasRuleFor(APP_RULES, `.${kept}`), `.${kept} stays (live reference, app.js)`);
  }
  // `.memda-chat-messages` is rendered by the shared conversation (public/js/memda/chat-conversation.js).
  assert.ok(hasRuleFor(APP_RULES, '.memda-chat-messages'), '.memda-chat-messages stays (live)');
});
