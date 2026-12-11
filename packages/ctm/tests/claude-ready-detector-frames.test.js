'use strict';
// The claude-code state detector's ready-composer vs. actively-generating classification, pinned
// against literal frame shapes.
//
// The refusal machinery these frames once guarded is gone (busy is never a refusal now), but the
// detector's frame classification itself is still load-bearing elsewhere (the generation gate,
// idle-prompt detection), so these truth-table pins live here.

const test = require('node:test');
const assert = require('node:assert');
const claude = require('../workers/state-detectors/claude-code');

// An idle composer: a local command result, a bare `❯` composer, and the idle footer.
const IDLE_FRAME = [
  '/model',
  '  ⎿  Set model to Fable 5 and saved as your default for new sessions',
  '',
  '❯ ',
  '──────────────────────────────────────────────',
  '  ▶▶ auto mode on (shift+tab to cycle) · ← for agents',
].join('\n');

const BUSY_FRAME = [
  '✻ Cranking… (12s · ↓ 1.2k tokens · esc to interrupt)',
  '',
  '❯ ',
  '  ▶▶ auto mode on (shift+tab to cycle) · esc to interrupt',
].join('\n');

test('the idle frame reads as a ready composer, not as generating', () => {
  assert.strictEqual(claude.detectReadyComposer(IDLE_FRAME), true);
  assert.strictEqual(claude.detectActivelyGenerating(IDLE_FRAME), false);
});

test('a genuinely working frame reads as generating, never as ready', () => {
  assert.strictEqual(claude.detectActivelyGenerating(BUSY_FRAME), true);
  assert.strictEqual(claude.detectReadyComposer(BUSY_FRAME), false);
});

// A ready composer under a rule with the paste-collapse footer: after a large bracketed paste
// collapses to a summary line, the TUI paints the ready composer (`❯`) under a rule and the
// footer `paste again to expand` instead of `? for shortcuts`. Before that change the idle-footer set
// did not carry that phrase, so a READY screen read as `composer_absent`.
const PASTE_COLLAPSE_FRAME = [
  '⏺ done',
  '',
  '❯ line one',
  '  line two',
  '  line three',
  '  line four',
  '  line five',
  '  summarize the pasted text in one line',
  '',
  '⏺ Five sequentially numbered placeholder lines ("line one" through "line five").',
  '',
  '✻ Baked for 2s · done 5:26 PM',
  '',
  '❯ ',
  '──────────────────────────────────────────────',
  '  paste again to expand',
].join('\n');

test('the bracketed-paste frame reads as a ready composer', () => {
  assert.strictEqual(claude.detectReadyComposer(PASTE_COLLAPSE_FRAME), true);
  assert.strictEqual(claude.detectActivelyGenerating(PASTE_COLLAPSE_FRAME), false);
});

// The phrase is ready-composer evidence, not a busy signal: a genuinely working frame that also
// carries `paste again to expand` must still read as generating, never as ready. (V2's busy check
// gates the footer test, so a busy status line wins even with the footer painted.)
const BUSY_WITH_PASTE_FOOTER = [
  '✻ Cranking… (12s · ↓ 1.2k tokens · esc to interrupt)',
  '',
  '❯ ',
  '──────────────────────────────────────────────',
  '  paste again to expand',
].join('\n');

test('a busy frame carrying the paste-again footer stays busy', () => {
  assert.strictEqual(claude.detectActivelyGenerating(BUSY_WITH_PASTE_FOOTER), true);
  assert.strictEqual(claude.detectReadyComposer(BUSY_WITH_PASTE_FOOTER), false);
});
