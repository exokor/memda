'use strict';

// Codex adapter tests.
//
// The adapter is screen-only: it reads the documented limit message Codex prints (openai/codex
// issue #12299) and the composer rows. Nothing here reads a file or runs a process. Fixtures are
// inline; the box zone is America/Los_Angeles.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const adapter = require('../lib/usage-limit/adapters/codex');
const { validateAdapter } = require('../lib/usage-limit/types');

// 10:00 America/Los_Angeles == 18:00Z; 14:00 == 22:00Z (PST, UTC-8).
const AT_1000_PT = Date.UTC(2026, 10, 27, 18, 0);
const AT_1400_PT = Date.UTC(2026, 10, 27, 22, 0);
const ZONE = 'America/Los_Angeles';

const PURCHASE_LINE = "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage "
  + 'to purchase more credits or try again at 1:36 PM. To continue this session, run codex resume abc.';
const RELATIVE_LINE = "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage "
  + 'or try again in 4 days 2 hours 46 minutes.';
const ADMIN_LINE = "You've hit your usage limit. Please send a request to your admin to raise your "
  + 'usage limit.';

function screen(text, rows) {
  return { text, rows: rows === undefined ? null : rows };
}

function composerRows(text) {
  return [{ text, wrapped: false, dim: false }];
}

test('validateAdapter accepts the codex adapter', () => {
  assert.doesNotThrow(() => validateAdapter(adapter));
  assert.strictEqual(adapter.providerId, 'codex');
  // The human name for the typed excerpt line lives on the ADAPTER, so the generic
  // core holds no provider spelling (the service line falls back to the id when a name is absent).
  assert.strictEqual(adapter.displayName, 'Codex');
  // The CLI harness this provider serves is the LAUNCHER's spelling (`codex-cli`), not
  // the adapter id — the mapping is provider data the registry reads, never a table inside the core.
  assert.deepEqual(adapter.harnesses, ['codex-cli']);
});

test('an absolute "try again at" reset parses in the box zone', () => {
  const fact = adapter.factFromScreen(screen(PURCHASE_LINE), AT_1000_PT, { timeZone: ZONE });
  assert.ok(fact, 'expected a fact');
  assert.strictEqual(fact.providerId, 'codex');
  assert.strictEqual(fact.limitKind, 'unknown');
  assert.strictEqual(fact.source, 'screen');
  assert.strictEqual(fact.at, AT_1000_PT);
  assert.strictEqual(fact.resetText, 'try again at 1:36 PM');
  assert.strictEqual(fact.resetsAtMs, Date.UTC(2026, 10, 27, 21, 36));
});

test('a clock time already past rolls to the next day', () => {
  const fact = adapter.factFromScreen(screen(PURCHASE_LINE), AT_1400_PT, { timeZone: ZONE });
  assert.ok(fact);
  assert.strictEqual(fact.resetsAtMs, Date.UTC(2026, 10, 28, 21, 36));
});

test('a relative "try again in" reset counts forward from `at`', () => {
  const fact = adapter.factFromScreen(screen(RELATIVE_LINE), AT_1000_PT, { timeZone: ZONE });
  assert.ok(fact);
  assert.strictEqual(fact.resetText, 'try again in 4 days 2 hours 46 minutes');
  assert.strictEqual(fact.resetsAtMs, AT_1000_PT + (4 * 24 * 60 + 2 * 60 + 46) * 60000);
});

test('the purchase wording sets paidOptionOffered', () => {
  const fact = adapter.factFromScreen(screen(PURCHASE_LINE), AT_1000_PT, { timeZone: ZONE });
  assert.ok(fact);
  assert.strictEqual(fact.paidOptionOffered, true);
});

test('the admin seat variant has no reset and offers no paid option', () => {
  const fact = adapter.factFromScreen(screen(ADMIN_LINE), AT_1000_PT, { timeZone: ZONE });
  assert.ok(fact);
  assert.strictEqual(fact.resetsAtMs, null);
  assert.strictEqual(fact.resetText, '');
  assert.strictEqual(fact.paidOptionOffered, false);
});

test('a curly-apostrophe message still matches', () => {
  const line = PURCHASE_LINE.replace("'", '’');
  const fact = adapter.factFromScreen(screen(line), AT_1000_PT, { timeZone: ZONE });
  assert.ok(fact);
  assert.strictEqual(fact.resetsAtMs, Date.UTC(2026, 10, 27, 21, 36));
});

test('a leading "■ " decoration does not stop the match', () => {
  const fact = adapter.factFromScreen(screen(`■ ${PURCHASE_LINE}`), AT_1000_PT, { timeZone: ZONE });
  assert.ok(fact);
  assert.strictEqual(fact.resetsAtMs, Date.UTC(2026, 10, 27, 21, 36));
});

test('the same message past the last 20 non-empty lines is not a fact', () => {
  const filler = Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n');
  const text = `${PURCHASE_LINE}\n${filler}`;
  assert.strictEqual(adapter.factFromScreen(screen(text), AT_1000_PT, { timeZone: ZONE }), null);
});

test('the "usage limit reset available" fixture is NOT a fact', () => {
  const text = '• You have 1 usage limit reset available. Run /usage to use one.';
  assert.strictEqual(adapter.factFromScreen(screen(text), AT_1000_PT, { timeZone: ZONE }), null);
});

test('a screen with no limit wording is not a fact', () => {
  assert.strictEqual(adapter.factFromScreen(screen('› hello world'), AT_1000_PT, { timeZone: ZONE }), null);
  assert.strictEqual(adapter.factFromScreen({ text: '' }, AT_1000_PT), null);
});

test('a wrapped message (80-column hard wrap) keeps its reset and paid option', () => {
  // The real message is 125 chars; an 80-column terminal splits it mid-word at ".../usage to p".
  const wrapped = "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to p\n"
    + 'urchase more credits or try again at 1:36 PM.';
  const fact = adapter.factFromScreen(screen(wrapped), AT_1000_PT, { timeZone: ZONE });
  assert.ok(fact, 'expected a fact from the wrapped message');
  assert.strictEqual(fact.resetText, 'try again at 1:36 PM');
  assert.strictEqual(fact.resetsAtMs, Date.UTC(2026, 10, 27, 21, 36));
  assert.strictEqual(fact.paidOptionOffered, true);
});

test('a message wrapped mid-phrase at "1:3|6 PM" still resolves the reset', () => {
  const wrapped = "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage "
    + 'to purchase more credits or try again at 1:3\n6 PM.';
  const fact = adapter.factFromScreen(screen(wrapped), AT_1000_PT, { timeZone: ZONE });
  assert.ok(fact, 'expected a fact from the mid-phrase wrap');
  assert.strictEqual(fact.resetText, 'try again at 1:36 PM');
  assert.strictEqual(fact.resetsAtMs, Date.UTC(2026, 10, 27, 21, 36));
  assert.strictEqual(fact.paidOptionOffered, true);
});

test('a wrapped message whose first line is within the last 20 lines still works', () => {
  const before = Array.from({ length: 30 }, (_, i) => `log line ${i}`).join('\n');
  const wrappedFirst = "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to p";
  const text = `${before}\n${wrappedFirst}\nurchase more credits or try again at 1:36 PM.\n`
    + 'after 1\nafter 2\nafter 3';
  const fact = adapter.factFromScreen(screen(text), AT_1000_PT, { timeZone: ZONE });
  assert.ok(fact, 'expected a fact when the opening line is inside the scan window');
  assert.strictEqual(fact.resetsAtMs, Date.UTC(2026, 10, 27, 21, 36));
  assert.strictEqual(fact.paidOptionOffered, true);
});

test('a relative reset wrapped inside a unit word is not truncated', () => {
  // The space join matches only "try again in 4 days" here; picking the longer parsing phrase avoids
  // the ~2 h 46 m error.
  const wrapped = "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage "
    + 'or try again in 4 days 2 hou\nrs 46 minutes.';
  const fact = adapter.factFromScreen(screen(wrapped), AT_1000_PT, { timeZone: ZONE });
  assert.ok(fact, 'expected a fact');
  assert.strictEqual(fact.resetText, 'try again in 4 days 2 hours 46 minutes');
  assert.strictEqual(fact.resetsAtMs, AT_1000_PT + (4 * 24 * 60 + 2 * 60 + 46) * 60000);
});

test('a message quoted inside prose is not a fact', () => {
  const text = "the error said: You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage "
    + 'to purchase more credits or try again at 1:36 PM.';
  assert.strictEqual(adapter.factFromScreen(screen(text), AT_1000_PT, { timeZone: ZONE }), null);
});

test('a message rendered inside backticks is not a fact', () => {
  const text = "`You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage "
    + 'to purchase more credits or try again at 1:36 PM.`';
  assert.strictEqual(adapter.factFromScreen(screen(text), AT_1000_PT, { timeZone: ZONE }), null);
});

test('the decoration form ("■ ") still matches', () => {
  const fact = adapter.factFromScreen(screen(`■ ${PURCHASE_LINE}`), AT_1000_PT, { timeZone: ZONE });
  assert.ok(fact, 'expected the bulleted line to match');
  assert.strictEqual(fact.resetsAtMs, Date.UTC(2026, 10, 27, 21, 36));
});

test('the adapter declares no hook or identity capability', () => {
  assert.strictEqual(Object.prototype.hasOwnProperty.call(adapter, 'probeIdentity'), false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(adapter, 'factFromHook'), false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(adapter, 'selfContinueFromHook'), false);
  assert.strictEqual(adapter.selfContinues, false);
  assert.strictEqual(adapter.resumeText, 'continue');
});

test('a Codex composer row reads as composer with its draft', () => {
  assert.deepEqual(adapter.readUi(screen('', composerRows('› continue'))), {
    ui: 'composer', cancelKey: null, draft: 'continue',
  });
});

test('an empty Codex composer reads as composer with an empty draft', () => {
  assert.deepEqual(adapter.readUi(screen('', composerRows('› '))), {
    ui: 'composer', cancelKey: null, draft: '',
  });
});

test('rows:null is unknown', () => {
  assert.deepEqual(adapter.readUi(screen('anything', null)), {
    ui: 'unknown', cancelKey: null, draft: null,
  });
});

test('a busy screen is unknown even with a composer row present', () => {
  const ui = adapter.readUi(screen('Working (5s • esc to interrupt)', composerRows('› continue')));
  assert.deepEqual(ui, { ui: 'unknown', cancelKey: null, draft: null });
});

test('a live selector dialog is unknown', () => {
  const rows = [
    { text: '❯ No, exit', wrapped: false, dim: false },
    { text: '  Yes, I trust this folder', wrapped: false, dim: false },
    { text: 'Enter to confirm · Esc to cancel', wrapped: false, dim: false },
  ];
  assert.deepEqual(adapter.readUi(screen('', rows)), { ui: 'unknown', cancelKey: null, draft: null });
});

test('rows present but no composer and not busy is unknown', () => {
  const rows = [{ text: 'gpt-5 xhigh · ~/ws/project', wrapped: false, dim: false }];
  assert.deepEqual(adapter.readUi(screen('', rows)), { ui: 'unknown', cancelKey: null, draft: null });
});

test('a numbered non-limit dialog does not read as composer', () => {
  // Numbered option rows are skipped by composerState; prove it, so a dialog is never mistaken for an
  // empty composer (which the resumer would submit into).
  const rows = [
    { text: '❯ 1. Yes, allow', wrapped: false, dim: false },
    { text: '  2. No', wrapped: false, dim: false },
  ];
  const ui = adapter.readUi(screen('', rows));
  assert.notStrictEqual(ui.ui, 'composer');
  assert.deepEqual(ui, { ui: 'unknown', cancelKey: null, draft: null });
});

test('the exported adapter passes validateAdapter (module load validates it)', () => {
  const fresh = require('../lib/usage-limit/adapters/codex');
  assert.doesNotThrow(() => validateAdapter(fresh));
});

test('two limit messages in the tail: the newest one wins', () => {
  const adapter = require('../lib/usage-limit/adapters/codex');
  const at = Date.UTC(2026, 10, 27, 18, 0, 0); // 10:00 AM PT
  const text = [
    "■ You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 10:30 AM.",
    'continue',
    "■ You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 1:36 PM.",
  ].join('\n');
  const fact = adapter.factFromScreen({ text, rows: null }, at, { timeZone: 'America/Los_Angeles' });
  assert.equal(fact.resetsAtMs, Date.UTC(2026, 10, 27, 21, 36));
});
