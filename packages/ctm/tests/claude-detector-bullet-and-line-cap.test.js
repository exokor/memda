'use strict';
// `⏺` / `●` is the assistant-message bullet, never a spinner glyph; a
// passive `<word> for <N><unit>` summary has no ellipsis and no open parenthesis group after the
// duration; every spinner/busy regex sees at most 512 characters of a line.

const test = require('node:test');
const assert = require('node:assert');
const claude = require('../workers/state-detectors/claude-code');
const codex = require('../workers/state-detectors/codex');

const COMPOSER = ['❯ ', '──────────────────────────────', '  ▶▶ auto mode on (shift+tab to cycle) · ← for agents'];

test('an assistant bullet with a duration or token count is not generation', () => {
  for (const bullet of [
    '⏺ The build finished (42s) and used 1,200 tokens',
    '⏺ Done. Tests passed (12s).',
    '● Finished the refactor (3m) and 4.1k tokens were used',
  ]) {
    assert.strictEqual(claude.detectActivelyGenerating(bullet), false, bullet);
    const frame = [bullet, '', ...COMPOSER].join('\n');
    assert.strictEqual(claude.detectActivelyGenerating(frame), false, `frame: ${bullet}`);
    assert.strictEqual(claude.detectReadyComposer(frame), true, `ready composer: ${bullet}`);
  }
});

test('real spinner glyph lines are still generation', () => {
  assert.strictEqual(claude.detectActivelyGenerating('✻ Cranking… (12s · ↓ 1.2k tokens · esc to interrupt)'), true);
  assert.strictEqual(claude.detectActivelyGenerating('✶ Waiting for 2 shells… (34s)'), true);
  assert.strictEqual(claude.detectActivelyGenerating('* Pondering (7s · ↓ 300 tokens)'), true);
});

test('a passive summary has no ellipsis and no open parenthesis group', () => {
  const passive = claude._test.isClaudePassivePromptLine;
  assert.strictEqual(passive('✻ Crunched for 6m 5s · done 2:29 PM'), true);
  assert.strictEqual(passive('✻ Worked for 12s'), true);
  assert.strictEqual(passive('Worked for 3m 1s'), true);
  assert.strictEqual(passive('✻ Waiting for 2 shells… (34s)'), false);
  assert.strictEqual(passive('✶ Searching for 5 matches… (3s'), false);
  assert.strictEqual(passive('✶ Searching for 5 matches… (3s · ↓ 1k tokens)'), false);
  assert.strictEqual(passive('✻ Crunched for 6m 5s (still going...)'), false);
});

test('a 32 KB digit line hands the Claude spinner regexes at most 512 characters', () => {
  const huge = '✻ ' + '1,'.repeat(16000);
  // Work counter, not a clock: printableLines clamps every line to
  // PRINTABLE_LINE_MAX_CHARS (workers/state-detectors/claude-code.js:81-89) before any
  // spinner/busy regex runs, so the quadratic `.*` prefix sees a bounded input however
  // long the line is. The clamp is the counter; the verdict on the raw line follows it.
  const [clamped] = claude._test.printableLines(huge);
  assert.equal(clamped.length, 512, 'the 32 KB line is clamped before a regex sees it');
  assert.equal(claude.detectActivelyGenerating(huge), false, 'the raw 32 KB line still resolves through that clamp');
});

test('printable lines are capped at 512 characters in both detectors', () => {
  const long = 'x'.repeat(5000);
  assert.strictEqual(claude._test.printableLines(long)[0].length, 512);
  assert.strictEqual(codex._test.printableLines(long)[0].length, 512);
});

test('the cap does not hide a busy line that fits in 512 characters', () => {
  assert.strictEqual(codex.detectActivelyGenerating('Working (12s • esc to interrupt)'), true);
});

// The busy-status regex shares the bullet defect and needs the group INSIDE parentheses.
// A panel row ('⏺ Agent finished 2m 10s · ↓ 3k tokens') goes through CLAUDE_AGENT_PANEL_ROW_RE, which is
// intentionally out of scope here (do not change), so it is not asserted here.
test('assistant bullets that start with a gerund are not generation; a real spinner still is', () => {
  for (const bullet of [
    '⏺ Running the suite now... done.',
    '⏺ Writing the fix is next…',
    '● Reading 3 files took 2s',
  ]) {
    const frame = [bullet, '', ...COMPOSER].join('\n');
    assert.strictEqual(claude.detectActivelyGenerating(frame), false, bullet);
    assert.strictEqual(claude.detectReadyComposer(frame), true, `ready composer: ${bullet}`);
  }
  assert.strictEqual(claude.detectActivelyGenerating('✻ Thinking… (12s · ↓ 3.9k tokens · esc to interrupt)'), true);
  assert.strictEqual(claude.detectActivelyGenerating('✽ Reading 3 files… (4s)'), true);
  // The spinner's first second has only the interrupt hint in the parentheses.
  assert.strictEqual(claude.detectActivelyGenerating('✻ Thinking… (esc to interrupt)'), true);
  assert.strictEqual(claude.detectActivelyGenerating('⏺ Done (esc to interrupt is how you stop it)'), false);
});
