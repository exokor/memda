'use strict';
/**
 * Item F — per-skill model fallback chain.
 *
 * Tests:
 *   - default single-model fallback when no candidates declared
 *   - opts.model_candidates wins over skill metadata
 *   - skill.trigger_config.model_candidates is honored
 *   - first-try success returns immediately
 *   - second-try success after first fails
 *   - all candidates fail throws aggregated error with attempts
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { runSkillWithFallback, _resolveCandidates } = require('../skills/skill-fallback');
const { getProviderHealthStatus } = require('../llm/provider-health-state');

const SKILL = { id: 'sk-1', name: 'fake', description: '' };

function fakeBrain() {
  const kv = new Map();
  return {
    getKv(key) {
      return kv.get(key) || '';
    },
    setKv(key, value) {
      kv.set(key, value);
    },
  };
}

describe('skill fallback chain', () => {
  describe('_resolveCandidates', () => {
    it('returns opts.model_candidates when provided', () => {
      const got = _resolveCandidates(SKILL, { model_candidates: ['a', 'b'] });
      assert.deepStrictEqual(got, ['a', 'b']);
    });

    it('returns skill.trigger_config.model_candidates when set', () => {
      const skill = Object.assign({}, SKILL, {
        trigger_config: JSON.stringify({ interval_ms: 60000, model_candidates: ['c', 'd'] }),
      });
      const got = _resolveCandidates(skill, {});
      assert.deepStrictEqual(got, ['c', 'd']);
    });

    it('returns single-element fallback when nothing else', () => {
      const got = _resolveCandidates(SKILL, { model: 'haiku-x' });
      assert.deepStrictEqual(got, ['haiku-x']);
    });

    it('opts.model_candidates wins over skill metadata', () => {
      const skill = Object.assign({}, SKILL, {
        trigger_config: JSON.stringify({ model_candidates: ['db-1'] }),
      });
      const got = _resolveCandidates(skill, { model_candidates: ['opts-1'] });
      assert.deepStrictEqual(got, ['opts-1']);
    });

    it('handles malformed trigger_config gracefully', () => {
      const skill = Object.assign({}, SKILL, { trigger_config: '{not json' });
      const got = _resolveCandidates(skill, { model: 'safe-default' });
      assert.deepStrictEqual(got, ['safe-default']);
    });
  });

  describe('runSkillWithFallback', () => {
    it('does not emit a borrowed skill name in telemetry', async () => {
      const telemetry = require('../telemetry');
      const originalTrack = telemetry.track;
      const events = [];
      telemetry.track = (event, metadata) => events.push({ event, metadata });
      try {
        await runSkillWithFallback({
          ...SKILL,
          name: 'private-borrowed-skill',
          source: 'codex-user',
        }, {
          model_candidates: ['first', 'second'],
          _runner: async (_skill, opts) => {
            if (opts.model === 'first') throw new Error('try the fallback');
            return { success: true };
          },
        });
      } finally {
        telemetry.track = originalTrack;
      }
      assert.equal(events.length, 2);
      const payload = JSON.stringify(events);
      assert.equal(payload.includes('private-borrowed-skill'), false);
      assert.match(payload, /borrowed:[a-f0-9]{16}/);
    });

    it('returns immediately on first-try success', async () => {
      const calls = [];
      const runner = async (skill, opts) => {
        calls.push(opts.model);
        return { success: true };
      };
      const result = await runSkillWithFallback(SKILL, {
        model_candidates: ['a', 'b', 'c'],
        _runner: runner,
      });
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0], 'a');
      assert.deepStrictEqual(result.attempts, [{ model: 'a', status: 'success' }]);
    });

    it('falls through to second model when first fails', async () => {
      const calls = [];
      const runner = async (skill, opts) => {
        calls.push(opts.model);
        if (opts.model === 'a') throw new Error('first fail');
        return { success: true };
      };
      const result = await runSkillWithFallback(SKILL, {
        model_candidates: ['a', 'b'],
        _runner: runner,
      });
      assert.deepStrictEqual(calls, ['a', 'b']);
      assert.strictEqual(result.attempts.length, 2);
      assert.strictEqual(result.attempts[0].status, 'failure');
      assert.strictEqual(result.attempts[1].status, 'success');
    });

    it('throws aggregated error when all candidates fail', async () => {
      const runner = async () => { throw new Error('all dead'); };
      try {
        await runSkillWithFallback(SKILL, {
          model_candidates: ['a', 'b'],
          _runner: runner,
        });
        assert.fail('should have thrown');
      } catch (err) {
        assert.match(err.message, /All 2 model candidate.s. failed/);
        assert.strictEqual(err.attempts.length, 2);
        assert.strictEqual(err.attempts[0].status, 'failure');
        assert.strictEqual(err.attempts[1].status, 'failure');
        assert.ok(err.cause);
      }
    });

    it('passes opts through to runner (decision_reason etc.)', async () => {
      let captured = null;
      const runner = async (skill, opts) => {
        captured = opts;
        return { success: true };
      };
      await runSkillWithFallback(SKILL, {
        model_candidates: ['a'],
        decision_reason: 'manual',
        _runner: runner,
      });
      assert.strictEqual(captured.decision_reason, 'manual');
      assert.strictEqual(captured.model, 'a');
    });

    it('falls back to default single-element list when no candidates', async () => {
      const calls = [];
      const runner = async (skill, opts) => {
        calls.push(opts.model);
        return { success: true };
      };
      await runSkillWithFallback(SKILL, {
        model: 'only-this-one',
        _runner: runner,
      });
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0], 'only-this-one');
    });

    it('records provider health failures for scheduler backpressure', async () => {
      const brain = fakeBrain();
      const runner = async () => {
        const err = new Error('Ollama API error: 503 server busy, maximum pending requests exceeded');
        err.status = 503;
        throw err;
      };

      try {
        await runSkillWithFallback(SKILL, {
          provider: 'ollama',
          model_candidates: ['gemma4:e4b'],
          brain,
          _runner: runner,
        });
        assert.fail('should have thrown');
      } catch (err) {
        assert.match(err.message, /All 1 model candidate/);
      }

      const health = getProviderHealthStatus('ollama', 'gemma4:e4b', { brain });
      assert.ok(health, 'provider failure should be persisted');
      assert.equal(health.ok, false);
      assert.equal(health.error_type, 'provider_unavailable');
    });
  });
});
