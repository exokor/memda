'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const {
  DIFFICULTY,
  assessDifficulty,
  routeModel,
  decideRoute,
  shouldEscalate,
} = require('../coding/model-router');
const { resolveDefaultRouterModels } = require('../coding-orchestrator');

const MODELS = {
  local: { provider: 'mlx', model: 'gemma4:e4b' },
  strong: { provider: 'mlx', model: 'gemma4:a4b' },
};

test('default router arms use the supported provider fast and quality tiers', () => {
  assert.deepEqual(resolveDefaultRouterModels('anthropic'), {
    local: { provider: 'anthropic', model: 'claude-haiku-4-5-20251001' },
    strong: { provider: 'anthropic', model: 'claude-opus-4-7' },
  });
  assert.equal(resolveDefaultRouterModels('unknown-provider'), null);
});

describe('model-router: difficulty assessment', () => {
  test('a short, seen (retrieval-hit) single-file task is simple', () => {
    const d = assessDifficulty({ prompt: 'Add a /health endpoint', fileHints: ['server.js'], retrievalHit: true });
    assert.equal(d.difficulty, DIFFICULTY.SIMPLE);
  });

  test('retrieval miss pushes toward hard (unseen)', () => {
    const d = assessDifficulty({ prompt: 'Add a /health endpoint', fileHints: ['server.js'], retrievalHit: false });
    assert.equal(d.difficulty, DIFFICULTY.HARD);
    assert.match(d.reasons.join(' '), /unseen|retrieval/i);
  });

  test('multi-file + multi-step keywords are hard even with a retrieval hit', () => {
    const d = assessDifficulty({
      prompt: 'Refactor the auth module across services and migrate the database schema, then update all callers',
      fileHints: ['a.js', 'b.js', 'c.js', 'd.js'],
      retrievalHit: true,
    });
    assert.equal(d.difficulty, DIFFICULTY.HARD);
  });

  test('explicit difficulty hint wins', () => {
    const easy = assessDifficulty({ prompt: 'x'.repeat(5000), explicitDifficulty: 'easy', retrievalHit: false });
    assert.equal(easy.difficulty, DIFFICULTY.SIMPLE);
    const hard = assessDifficulty({ prompt: 'tiny', explicitDifficulty: 'hard', retrievalHit: true });
    assert.equal(hard.difficulty, DIFFICULTY.HARD);
  });
});

describe('model-router: route decision', () => {
  test('simple → local, hard → strong', () => {
    const simple = decideRoute({ prompt: 'Add a /health endpoint', fileHints: ['server.js'], retrievalHit: true, models: MODELS });
    assert.deepEqual({ provider: simple.model.provider, model: simple.model.model }, MODELS.local);
    const hard = decideRoute({ prompt: 'tiny', explicitDifficulty: 'hard', models: MODELS });
    assert.deepEqual({ provider: hard.model.provider, model: hard.model.model }, MODELS.strong);
  });

  test('routeModel falls back to local when no strong model is configured', () => {
    const m = routeModel({ difficulty: DIFFICULTY.HARD, models: { local: MODELS.local } });
    assert.deepEqual(m, MODELS.local);
  });

  test('decideRoute returns difficulty + reasons for observability', () => {
    const r = decideRoute({ prompt: 'tiny', retrievalHit: false, models: MODELS });
    assert.ok(r.difficulty);
    assert.ok(Array.isArray(r.reasons));
    assert.ok(r.model);
  });
});

describe('model-router: runtime escalation', () => {
  test('escalates when the local model loops / produces no decisive action past the budget', () => {
    const esc = shouldEscalate({
      behavioral: { validToolCallRate: 0.2, decisiveActionRate: 0, readLoopRate: 0.8 },
      turn: 6,
      maxLocalTurns: 5,
    });
    assert.equal(esc.escalate, true);
    assert.match(esc.reason, /loop|decisive|invalid/i);
  });

  test('does NOT escalate while the local model is making progress', () => {
    const esc = shouldEscalate({
      behavioral: { validToolCallRate: 1, decisiveActionRate: 1, readLoopRate: 0 },
      turn: 8,
      maxLocalTurns: 5,
    });
    assert.equal(esc.escalate, false);
  });

  test('does NOT escalate before the local-turn budget is reached', () => {
    const esc = shouldEscalate({
      behavioral: { validToolCallRate: 0, decisiveActionRate: 0, readLoopRate: 1 },
      turn: 2,
      maxLocalTurns: 5,
    });
    assert.equal(esc.escalate, false);
  });

  test('escalation is a no-op when no strong model is available', () => {
    const esc = shouldEscalate({
      behavioral: { readLoopRate: 1, decisiveActionRate: 0 },
      turn: 9, maxLocalTurns: 5, hasStrongModel: false,
    });
    assert.equal(esc.escalate, false);
  });
});
