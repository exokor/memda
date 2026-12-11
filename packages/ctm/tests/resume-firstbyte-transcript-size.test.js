'use strict';

// A live incident: the first-byte watchdog is a FLAT 25s regardless of how much history the agent
// has to load. A session with a large transcript was declared dead at firstByteMs 0 ("Claude Code
// started but produced no terminal output") after only ~27s, while the same session could
// legitimately take minutes to paint. A deadline that cannot tell a big cold load from a wedged
// process will keep condemning big sessions.
//
// The rule: the first-byte budget scales with the transcript the agent must load, floored at
// today's value (so small sessions are byte-identical) and capped so a genuinely wedged spawn
// still fails in bounded time.

const assert = require('node:assert/strict');
const test = require('node:test');
const { resumeFirstByteBudgetMs, RESUME_FIRSTBYTE_BASE_MS, RESUME_FIRSTBYTE_MAX_MS } = require('../lib/resume-firstbyte-budget');

test('a small session keeps today\'s flat budget exactly', () => {
  assert.equal(resumeFirstByteBudgetMs({ baseMs: 25000, transcriptBytes: 0 }), 25000);
  assert.equal(resumeFirstByteBudgetMs({ baseMs: 25000, transcriptBytes: 200 * 1024 }), 25000);
});

test('a large transcript gets a budget well past the elapsed-time it died at', () => {
  const budget = resumeFirstByteBudgetMs({ baseMs: 25000, transcriptBytes: 20 * 1024 * 1024 });
  assert.ok(budget > 30000, `a 20MB transcript must outlive a 30s death, got ${budget}`);
  assert.ok(budget >= 60000, `a 20MB transcript deserves at least a minute, got ${budget}`);
});

test('the budget is capped so a genuinely wedged spawn still fails in bounded time', () => {
  const huge = resumeFirstByteBudgetMs({ baseMs: 25000, transcriptBytes: 10 * 1024 * 1024 * 1024 });
  assert.equal(huge, RESUME_FIRSTBYTE_MAX_MS);
  assert.ok(RESUME_FIRSTBYTE_MAX_MS <= 300000, 'cap stays inside a few minutes');
});

test('the budget never goes below the caller\'s configured base', () => {
  assert.equal(resumeFirstByteBudgetMs({ baseMs: 40000, transcriptBytes: 0 }), 40000);
  assert.ok(resumeFirstByteBudgetMs({ baseMs: 40000, transcriptBytes: 20 * 1024 * 1024 }) >= 40000);
});

test('garbage inputs fall back to the base (never to zero or NaN)', () => {
  assert.equal(resumeFirstByteBudgetMs({ baseMs: 25000, transcriptBytes: NaN }), 25000);
  assert.equal(resumeFirstByteBudgetMs({}), RESUME_FIRSTBYTE_BASE_MS);
  assert.equal(resumeFirstByteBudgetMs(null), RESUME_FIRSTBYTE_BASE_MS);
});
