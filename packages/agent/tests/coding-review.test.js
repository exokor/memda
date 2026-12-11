'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  buildSubtaskReviewPrompt,
  buildFinalReviewPrompt,
  parseVerdict,
  selectReviewer,
  runReview,
  reviewFinal,
} = require('../coding-review');

describe('coding-review', () => {
  describe('buildSubtaskReviewPrompt', () => {
    it('includes subtask title and prompt in the output', () => {
      const subtask = { title: 'Add login endpoint', prompt: 'Create POST /login that validates credentials' };
      const diff = '+ app.post("/login", handler);';
      const result = buildSubtaskReviewPrompt(subtask, diff);

      assert.ok(result.includes('Add login endpoint'), 'should include subtask title');
      assert.ok(result.includes('Create POST /login that validates credentials'), 'should include subtask prompt');
    });

    it('includes the diff content', () => {
      const subtask = { title: 'Fix bug', prompt: 'Fix the null check' };
      const diff = '- if (x) {\n+ if (x != null) {';
      const result = buildSubtaskReviewPrompt(subtask, diff);

      assert.ok(result.includes(diff), 'should include the diff');
    });

    it('asks for JSON reply', () => {
      const subtask = { title: 'Task', prompt: 'Do something' };
      const diff = '+ code';
      const result = buildSubtaskReviewPrompt(subtask, diff);

      assert.ok(result.includes('Reply with JSON'), 'should ask for JSON reply');
    });

    it('mentions pass, issues, and severity in expected output format', () => {
      const subtask = { title: 'Task', prompt: 'Do something' };
      const diff = '+ code';
      const result = buildSubtaskReviewPrompt(subtask, diff);

      assert.ok(result.includes('pass'), 'should mention pass field');
      assert.ok(result.includes('issues'), 'should mention issues field');
      assert.ok(result.includes('severity'), 'should mention severity field');
    });
  });

  describe('buildFinalReviewPrompt', () => {
    it('includes the original request', () => {
      const request = 'Build a REST API for user management';
      const diff = '+ const express = require("express");';
      const result = buildFinalReviewPrompt(request, diff);

      assert.ok(result.includes(request), 'should include the original request');
    });

    it('includes the diff', () => {
      const request = 'Build something';
      const diff = '+ new code line\n- old code line';
      const result = buildFinalReviewPrompt(request, diff);

      assert.ok(result.includes(diff), 'should include the diff');
    });

    it('mentions cross-file consistency', () => {
      const result = buildFinalReviewPrompt('request', 'diff');

      assert.ok(
        result.toLowerCase().includes('cross-file consistency'),
        'should mention cross-file consistency'
      );
    });

    it('asks for JSON reply with summary field', () => {
      const result = buildFinalReviewPrompt('request', 'diff');

      assert.ok(result.includes('Reply with JSON'), 'should ask for JSON reply');
      assert.ok(result.includes('summary'), 'should mention summary field');
    });
  });

  describe('parseVerdict', () => {
    it('parses valid JSON from mixed text', () => {
      const text = 'Here is my review:\n\n```json\n{"pass": true, "issues": [], "severity": "minor"}\n```\nDone.';
      const result = parseVerdict(text);

      assert.strictEqual(result.pass, true);
      assert.deepStrictEqual(result.issues, []);
      assert.strictEqual(result.severity, 'minor');
    });

    it('parses JSON without code fences', () => {
      const text = 'The code looks good. {"pass": true, "issues": [], "severity": "minor"} That is all.';
      const result = parseVerdict(text);

      assert.strictEqual(result.pass, true);
    });

    it('parses a failing verdict with issues', () => {
      const text = '{"pass": false, "issues": ["Missing input validation", "SQL injection risk"], "severity": "blocker"}';
      const result = parseVerdict(text);

      assert.strictEqual(result.pass, false);
      assert.strictEqual(result.issues.length, 2);
      assert.strictEqual(result.severity, 'blocker');
    });

    it('parses verdict with summary field', () => {
      const text = '{"pass": true, "issues": [], "severity": "minor", "summary": "All good"}';
      const result = parseVerdict(text);

      assert.strictEqual(result.summary, 'All good');
    });

    it('returns blocker on unparseable text', () => {
      const result = parseVerdict('No JSON here at all');

      assert.strictEqual(result.pass, false);
      assert.strictEqual(result.severity, 'blocker');
      assert.ok(result.issues.length > 0, 'should have at least one issue');
      assert.ok(result.issues[0].includes('parse'), 'should mention parse failure');
    });

    it('returns blocker on empty input', () => {
      const result = parseVerdict('');

      assert.strictEqual(result.pass, false);
      assert.strictEqual(result.severity, 'blocker');
    });

    it('ignores JSON objects without a pass field', () => {
      const text = '{"foo": "bar"} and then {"pass": false, "issues": ["bug"], "severity": "major"}';
      const result = parseVerdict(text);

      assert.strictEqual(result.pass, false);
      assert.deepStrictEqual(result.issues, ['bug']);
      assert.strictEqual(result.severity, 'major');
    });
  });

  describe('selectReviewer', () => {
    it('prefers a different provider than the worker', () => {
      const reviewer = selectReviewer({
        workerProvider: 'anthropic',
        reviewers: [
          { kind: 'model', providerType: 'anthropic', model: 'claude' },
          { kind: 'model', providerType: 'openai', model: 'gpt' },
        ],
      });

      assert.strictEqual(reviewer.providerType, 'openai');
    });

    // Review fix: no "no authority" exemption — the only bypass is an
    // EXPLICIT reviewer/reviewers pin. No brain threaded through => skipped,
    // never the legacy claude-code default.
    it('review fix: no brain threaded through => skipped, never a default claude-code spawn', () => {
      const reviewer = selectReviewer({ workerProvider: 'anthropic' });

      assert.strictEqual(reviewer.kind, 'skipped');
      assert.strictEqual(reviewer.reason, 'no_listed_reviewer');
    });

    it('review fix: an EXPLICIT opts.reviewer pin is honored even with no brain', () => {
      const pinned = { kind: 'model', providerType: 'openai', model: 'gpt-5.4-mini' };
      const reviewer = selectReviewer({ workerProvider: 'anthropic', reviewer: pinned });
      assert.strictEqual(reviewer, pinned);
    });

    // With a brain,
    // the default reviewer is the first listed fallback route, never a
    // hard-coded claude-code spawn.
    it('picks the first listed fallback route as the default reviewer, not a hard-coded claude-code spawn', () => {
      const brain = {
        getDb: () => ({}),
        getModelRoutingPolicy: () => ({
          policy: { seeded_at: '2026-09-24T00:00:00.000Z' },
          routes: {
            effective: [
              { provider_id: 'openai-1', provider_type: 'openai', runtime_type: 'openai', model_id: 'gpt-5.4-mini', enabled: true },
            ],
          },
        }),
      };
      const reviewer = selectReviewer({ workerProvider: 'anthropic', brain });
      assert.strictEqual(reviewer.kind, 'model');
      assert.strictEqual(reviewer.providerType, 'openai');
      assert.strictEqual(reviewer.providerId, 'openai-1');
      assert.notStrictEqual(reviewer.runnerId, 'claude-code');
    });

    // Listed CLI routes must resolve to a REAL registered agent runner id
    // ('claude-code' / 'codex'), not the runtime_type ('claude-cli' / 'codex-cli').
    const listBrain = (effective) => ({
      getDb: () => ({}),
      getModelRoutingPolicy: () => ({ policy: { seeded_at: '2026-09-24T00:00:00.000Z' }, routes: { effective } }),
    });
    for (const [runtimeType, runnerId, providerType] of [['claude-cli', 'claude-code', 'anthropic'], ['codex-cli', 'codex', 'openai']]) {
      it(`a listed ${runtimeType} route reviews through the registered runner ${runnerId}`, () => {
        const brain = listBrain([{ provider_id: null, provider_type: runtimeType, runtime_type: runtimeType, enabled: true }]);
        const reviewer = selectReviewer({ workerProvider: 'google', brain });
        assert.strictEqual(reviewer.kind, 'agent');
        assert.strictEqual(reviewer.runnerId, runnerId);
        assert.strictEqual(reviewer.providerType, providerType);
        assert.ok(require('../agent-runners').getAgentRunner(reviewer.runnerId), 'runner id resolves in the real registry');
      });
    }

    it('worker anthropic + list [claude-cli, openai-1] picks openai-1 (claude-cli is the same provider as the worker)', () => {
      const brain = listBrain([
        { provider_id: null, provider_type: 'claude-cli', runtime_type: 'claude-cli', enabled: true },
        { provider_id: 'openai-1', provider_type: 'openai', runtime_type: 'openai', model_id: 'gpt-5.4-mini', enabled: true },
      ]);
      const reviewer = selectReviewer({ workerProvider: 'anthropic', brain });
      assert.strictEqual(reviewer.providerId, 'openai-1');
    });

    it('no listed reviewer returns a first-class skipped verdict, never a silent claude-code spawn', async () => {
      const brain = {
        getDb: () => ({}),
        getModelRoutingPolicy: () => ({ policy: { seeded_at: '2026-09-24T00:00:00.000Z' }, routes: { effective: [] } }),
      };
      const reviewer = selectReviewer({ workerProvider: 'anthropic', brain });
      assert.strictEqual(reviewer.kind, 'skipped');
      assert.strictEqual(reviewer.reason, 'no_listed_reviewer');

      const verdict = await runReview('review this diff', { workerProvider: 'anthropic', brain });
      assert.strictEqual(verdict.pass, true);
      assert.strictEqual(verdict.skipped, true);
      assert.strictEqual(verdict.reviewer.kind, 'skipped');
    });

    // reviewFinal is a separate call path from reviewSubtask/runReview
    // (finalization-service.js -> coding-review.reviewFinal) — must honor the
    // same contract when brain is threaded through.
    it('reviewFinal: no listed reviewer => skipped surfaced, never a claude-code spawn', async () => {
      const brain = {
        getDb: () => ({}),
        getModelRoutingPolicy: () => ({ policy: { seeded_at: '2026-09-24T00:00:00.000Z' }, routes: { effective: [] } }),
      };
      const verdict = await reviewFinal('do the thing', 'diff...', { workerProvider: 'anthropic', brain });
      assert.strictEqual(verdict.pass, true);
      assert.strictEqual(verdict.skipped, true);
      assert.strictEqual(verdict.reviewer.kind, 'skipped');
    });

    it('reviewFinal: an EXPLICIT opts.reviewer pin still routes to that reviewer with no brain', async () => {
      const seen = [];
      const provider = {
        type: 'openai',
        async chat(params) { seen.push(params.model); return { content: '{"pass":true,"issues":[],"severity":"minor","summary":"ok"}' }; },
      };
      const verdict = await reviewFinal('do the thing', 'diff...', {
        workerProvider: 'anthropic',
        reviewer: { kind: 'model', providerType: 'openai', model: 'gpt-5.4-mini', provider },
      });
      assert.strictEqual(verdict.pass, true);
      assert.deepEqual(seen, ['gpt-5.4-mini']);
    });
  });

  describe('runReview', () => {
    it('runs a model reviewer when a provider is supplied', async () => {
      let seenPrompt = '';
      const provider = {
        type: 'openai',
        async chat(params) {
          seenPrompt = params.messages[0].content;
          return {
            content: '{"pass":true,"issues":[],"severity":"minor","summary":"ok"}',
            provider: 'openai',
            model: params.model,
          };
        },
      };

      const verdict = await runReview('review this diff', {
        reviewer: { kind: 'model', providerType: 'openai', model: 'gpt-review', provider },
      });

      assert.strictEqual(seenPrompt, 'review this diff');
      assert.strictEqual(verdict.pass, true);
      assert.strictEqual(verdict.summary, 'ok');
      assert.strictEqual(verdict.reviewer.providerType, 'openai');
      assert.strictEqual(verdict.reviewer.model, 'gpt-review');
    });
  });
});
