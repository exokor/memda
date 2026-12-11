'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  isFrontendTask,
  inferAudience,
  loadFrontendDesignBlock,
  buildAgentSystemPrompt,
  buildPlanningPrompt,
} = require('../coding-prompts');

test('isFrontendTask: returns true for HTML file hint', () => {
  assert.strictEqual(isFrontendTask(['site/index.html'], ''), true);
});

test('isFrontendTask: returns true for CSS / JSX / TSX / Vue / Svelte hints', () => {
  for (const ext of ['styles.css', 'App.jsx', 'Page.tsx', 'Hero.vue', 'Nav.svelte', 'page.astro']) {
    assert.strictEqual(isFrontendTask([ext], ''), true, `ext ${ext} should be detected`);
  }
});

test('isFrontendTask: returns false for backend-only hints', () => {
  assert.strictEqual(isFrontendTask(['lib/db.go', 'server.py'], 'fix migration'), false);
});

test('isFrontendTask: detects keyword-only requests with no file hints', () => {
  for (const task of [
    'build a portfolio site',
    'design a landing page',
    'add a hero section',
    'create a website for my band',
    'rebuild the nav bar',
  ]) {
    assert.strictEqual(isFrontendTask([], task), true, `task "${task}" should be detected`);
  }
});

test('isFrontendTask: ignores empty / missing inputs', () => {
  assert.strictEqual(isFrontendTask(null, null), false);
  assert.strictEqual(isFrontendTask(undefined, undefined), false);
  assert.strictEqual(isFrontendTask([], ''), false);
});

test('inferAudience: matches young-person phrasing', () => {
  const result = inferAudience('Build a portfolio website for a young person');
  assert.ok(result);
  assert.match(result.audience, /young person/);
  assert.match(result.register, /playful/);
});

test('inferAudience: matches artist phrasing', () => {
  const result = inferAudience('Landing page for a painter showing recent work');
  assert.ok(result);
  assert.match(result.audience, /creative/);
});

test('inferAudience: matches SaaS phrasing', () => {
  const result = inferAudience('Build the marketing site for a SaaS startup');
  assert.ok(result);
  assert.match(result.audience, /landing-page/);
});

test('inferAudience: matches executive phrasing', () => {
  const result = inferAudience('for executives');
  assert.ok(result);
  assert.match(result.audience, /executives/i);
});

test('inferAudience: matches local-business phrasing', () => {
  const result = inferAudience('Website for a coffee shop in Oakland');
  assert.ok(result);
  assert.match(result.audience, /local-business/);
});

test('inferAudience: returns null for non-matching requests', () => {
  assert.strictEqual(inferAudience('Fix the rate limiter bug'), null);
  assert.strictEqual(inferAudience(''), null);
  assert.strictEqual(inferAudience(null), null);
});

test('loadFrontendDesignBlock: includes inline summary', () => {
  const block = loadFrontendDesignBlock({ available: true });
  assert.match(block, /Frontend Design Discipline/);
  assert.match(block, /CHECK AGAINST AI DESIGN TELLS/);
  assert.match(block, /AUDIENCE FIRST/);
  assert.match(block, /SCREENSHOT/);
});

test('loadFrontendDesignBlock: empty when unavailable', () => {
  assert.strictEqual(loadFrontendDesignBlock({ available: false }), '');
});

test('system prompt: injects discipline section when frontend file hints present', () => {
  const p = buildAgentSystemPrompt({
    taskFileHints: ['site/index.html', 'site/css/style.css'],
    runtimeContext: { userTask: '' },
  });
  assert.match(p, /Frontend Design Discipline/);
  assert.match(p, /CHECK AGAINST AI DESIGN TELLS/);
});

test('system prompt: injects discipline section when keyword detected', () => {
  const p = buildAgentSystemPrompt({
    taskFileHints: [],
    runtimeContext: { userTask: 'Build a portfolio for a young person' },
  });
  assert.match(p, /Frontend Design Discipline/);
});

test('system prompt: omits discipline section for backend tasks', () => {
  const p = buildAgentSystemPrompt({
    taskFileHints: ['lib/db.go'],
    runtimeContext: { userTask: 'Fix the sqlite migration' },
  });
  assert.doesNotMatch(p, /Frontend Design Discipline/);
  assert.doesNotMatch(p, /CHECK AGAINST AI DESIGN TELLS/);
});

test('planning prompt: injects Audience section when audience inferable', () => {
  const p = buildPlanningPrompt('Build a portfolio for a young person who paints birds', {});
  assert.match(p, /## Audience/);
  assert.match(p, /young person/);
});

test('planning prompt: omits Audience section when no signal in request', () => {
  const p = buildPlanningPrompt('Refactor the logging module to use pino', {});
  assert.doesNotMatch(p, /## Audience/);
});
