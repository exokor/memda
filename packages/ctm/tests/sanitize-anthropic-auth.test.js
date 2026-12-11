'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { sanitizeAnthropicAuth } = require('../lib/sanitize-anthropic-auth');

describe('sanitizeAnthropicAuth', () => {
  let origOptOut;

  beforeEach(() => {
    origOptOut = process.env.CTM_KEEP_ANTHROPIC_ENV_FOR_CLAUDE;
    delete process.env.CTM_KEEP_ANTHROPIC_ENV_FOR_CLAUDE;
  });

  afterEach(() => {
    if (origOptOut !== undefined) process.env.CTM_KEEP_ANTHROPIC_ENV_FOR_CLAUDE = origOptOut;
    else delete process.env.CTM_KEEP_ANTHROPIC_ENV_FOR_CLAUDE;
  });

  describe('placeholder pass (no cmd)', () => {
    it('drops placeholder AUTH_TOKEN + companion vars when API_KEY is real', () => {
      const env = {
        ANTHROPIC_API_KEY: 'sk-ant-api03-real',
        ANTHROPIC_AUTH_TOKEN: 'sk-ant-api03-unused',
        ANTHROPIC_BASE_URL: 'https://gateway.example.com',
        ANTHROPIC_CUSTOM_HEADERS_B64: 'aGVhZGVycw==',
      };
      sanitizeAnthropicAuth(env);
      assert.equal(env.ANTHROPIC_API_KEY, 'sk-ant-api03-real');
      assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
      assert.equal(env.ANTHROPIC_BASE_URL, undefined);
      assert.equal(env.ANTHROPIC_CUSTOM_HEADERS_B64, undefined);
    });

    it('keeps real AUTH_TOKEN when no API_KEY and no cmd', () => {
      const env = {
        ANTHROPIC_AUTH_TOKEN: 'sk-ant-oat01-realtoken',
        ANTHROPIC_BASE_URL: 'http://localhost:3458',
      };
      sanitizeAnthropicAuth(env);
      // No cmd → only the placeholder rule runs, and that requires API_KEY
      assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'sk-ant-oat01-realtoken');
      assert.equal(env.ANTHROPIC_BASE_URL, 'http://localhost:3458');
    });
  });

  describe('claude-spawn pass', () => {
    it('strips env-injected Anthropic auth when cmd is "claude"', () => {
      const env = {
        ANTHROPIC_API_KEY: 'sk-ant-api03-stale',
        ANTHROPIC_AUTH_TOKEN: 'sk-ant-oat01-rotated',
        ANTHROPIC_BASE_URL: 'http://localhost:3458',
        ANTHROPIC_CUSTOM_HEADERS_B64: 'aGVhZGVycw==',
        OTHER: 'kept',
      };
      sanitizeAnthropicAuth(env, 'claude');
      assert.equal(env.ANTHROPIC_API_KEY, undefined, 'API_KEY should be stripped');
      assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined, 'AUTH_TOKEN should be stripped');
      assert.equal(env.ANTHROPIC_BASE_URL, undefined, 'BASE_URL should be stripped');
      assert.equal(env.ANTHROPIC_CUSTOM_HEADERS_B64, undefined, 'custom headers should be stripped');
      assert.equal(env.OTHER, 'kept', 'unrelated vars should be preserved');
    });

    it('matches /usr/local/bin/claude (full path)', () => {
      const env = { ANTHROPIC_API_KEY: 'sk-ant-stale' };
      sanitizeAnthropicAuth(env, '/usr/local/bin/claude');
      assert.equal(env.ANTHROPIC_API_KEY, undefined);
    });

    it('matches "claude --resume <id>" (cmd with args)', () => {
      const env = { ANTHROPIC_AUTH_TOKEN: 'stale' };
      sanitizeAnthropicAuth(env, 'claude --resume abc');
      assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
    });

    it('does NOT strip for other commands (codex, gemini, bash)', () => {
      for (const cmd of ['codex', 'gemini', 'bash', '/bin/bash', 'opencode']) {
        const env = {
          ANTHROPIC_API_KEY: 'sk-ant-real',
          ANTHROPIC_AUTH_TOKEN: 'sk-ant-oat01-real',
          ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
        };
        sanitizeAnthropicAuth(env, cmd);
        assert.equal(env.ANTHROPIC_API_KEY, 'sk-ant-real', `${cmd}: API_KEY should be preserved`);
        assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'sk-ant-oat01-real', `${cmd}: AUTH_TOKEN should be preserved`);
        assert.equal(env.ANTHROPIC_BASE_URL, 'https://api.anthropic.com', `${cmd}: BASE_URL should be preserved`);
      }
    });

    it('does NOT match commands containing "claude" as a substring', () => {
      // E.g. a custom wrapper called "myclaude" or "claude-helper" should NOT
      // trip the strip — only the actual `claude` CLI should.
      for (const cmd of ['myclaude', 'claude-helper', 'claudette']) {
        const env = { ANTHROPIC_API_KEY: 'real' };
        sanitizeAnthropicAuth(env, cmd);
        assert.equal(env.ANTHROPIC_API_KEY, 'real', `${cmd}: should not match`);
      }
    });

    it('respects CTM_KEEP_ANTHROPIC_ENV_FOR_CLAUDE opt-out', () => {
      process.env.CTM_KEEP_ANTHROPIC_ENV_FOR_CLAUDE = '1';
      const env = {
        ANTHROPIC_API_KEY: 'sk-ant-real',
        ANTHROPIC_AUTH_TOKEN: 'sk-ant-oat01-real',
        ANTHROPIC_BASE_URL: 'https://corporate.gateway.com',
      };
      sanitizeAnthropicAuth(env, 'claude');
      assert.equal(env.ANTHROPIC_API_KEY, 'sk-ant-real');
      assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'sk-ant-oat01-real');
      assert.equal(env.ANTHROPIC_BASE_URL, 'https://corporate.gateway.com');
    });
  });

  describe('combined passes', () => {
    it('placeholder pass then claude-strip both fire when cmd is claude', () => {
      const env = {
        ANTHROPIC_API_KEY: 'sk-ant-api03-real',
        ANTHROPIC_AUTH_TOKEN: 'sk-ant-api03-unused',
        ANTHROPIC_BASE_URL: 'https://placeholder',
      };
      sanitizeAnthropicAuth(env, 'claude');
      // Both passes contribute — final state is everything stripped.
      assert.equal(env.ANTHROPIC_API_KEY, undefined);
      assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
      assert.equal(env.ANTHROPIC_BASE_URL, undefined);
    });

    it('returns the env object for chaining', () => {
      const env = { OTHER: 'x' };
      const result = sanitizeAnthropicAuth(env, 'claude');
      assert.equal(result, env);
    });
  });

  // The worker
  // carve-out -- a ctmw_ token + loopback proxy base URL must survive the claude-spawn
  // strip; a real key with the same shaped base URL, or a ctmw_ token with a
  // non-loopback base URL, must still be stripped as today.
  //
  // Follow-up: the carve-out trusts a pair ONLY when the
  // LAUNCH supplied it (`options.launchEnv`, the resolution's own `msg.env`). A same-shaped pair
  // that came in through the ambient `process.env` is not this launch's credential and is
  // stripped like any other env-injected Anthropic auth.
  describe('worker token carve-out', () => {
    const WORKER_TOKEN = 'ctmw_' + '0'.repeat(32);
    const WORKER_BASE_URL = 'http://127.0.0.1:3459/r/anthropic-oauth';

    it('keeps a ctmw_ token + loopback proxy base URL the LAUNCH supplied for a claude spawn', () => {
      const env = {
        ANTHROPIC_AUTH_TOKEN: WORKER_TOKEN,
        ANTHROPIC_BASE_URL: WORKER_BASE_URL,
        ANTHROPIC_MODEL: 'claude-sonnet-5',
      };
      sanitizeAnthropicAuth(env, 'claude', {
        launchEnv: { ANTHROPIC_AUTH_TOKEN: WORKER_TOKEN, ANTHROPIC_BASE_URL: WORKER_BASE_URL },
      });
      assert.equal(env.ANTHROPIC_AUTH_TOKEN, WORKER_TOKEN);
      assert.equal(env.ANTHROPIC_BASE_URL, WORKER_BASE_URL);
      assert.equal(env.ANTHROPIC_MODEL, 'claude-sonnet-5');
    });

    it('strips a ctmw_ pair that arrived only through the ambient env (no launch env at all)', () => {
      const env = { ANTHROPIC_AUTH_TOKEN: WORKER_TOKEN, ANTHROPIC_BASE_URL: WORKER_BASE_URL };
      sanitizeAnthropicAuth(env, 'claude');
      assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
      assert.equal(env.ANTHROPIC_BASE_URL, undefined);
    });

    it('strips a ctmw_ pair when the launch env does not carry it', () => {
      const env = { ANTHROPIC_AUTH_TOKEN: WORKER_TOKEN, ANTHROPIC_BASE_URL: WORKER_BASE_URL };
      sanitizeAnthropicAuth(env, 'claude', { launchEnv: { CTM_WORKER_AGENT: 'claude' } });
      assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
      assert.equal(env.ANTHROPIC_BASE_URL, undefined);
    });

    it('does not trust a launch pair that differs from the merged env pair (equality, never shape)', () => {
      // Merge order makes the launch pair win, so a mismatch can only mean the value in `env`
      // came from somewhere else -- it must not be kept on the strength of its shape alone.
      const env = { ANTHROPIC_AUTH_TOKEN: WORKER_TOKEN, ANTHROPIC_BASE_URL: WORKER_BASE_URL };
      sanitizeAnthropicAuth(env, 'claude', {
        launchEnv: { ANTHROPIC_AUTH_TOKEN: 'ctmw_' + '9'.repeat(32), ANTHROPIC_BASE_URL: WORKER_BASE_URL },
      });
      assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
      assert.equal(env.ANTHROPIC_BASE_URL, undefined);
    });

    it('strips a real key even with the loopback base URL shape (not a ctmw_ token)', () => {
      const env = {
        ANTHROPIC_AUTH_TOKEN: 'sk-ant-oat01-realtoken',
        ANTHROPIC_BASE_URL: WORKER_BASE_URL,
      };
      sanitizeAnthropicAuth(env, 'claude', {
        launchEnv: { ANTHROPIC_AUTH_TOKEN: 'sk-ant-oat01-realtoken', ANTHROPIC_BASE_URL: WORKER_BASE_URL },
      });
      assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
      assert.equal(env.ANTHROPIC_BASE_URL, undefined);
    });

    it('strips a ctmw_ token pointed at a non-loopback base URL', () => {
      const env = {
        ANTHROPIC_AUTH_TOKEN: 'ctmw_' + '1'.repeat(32),
        ANTHROPIC_BASE_URL: 'https://not-loopback.example.com/r/anthropic-oauth',
      };
      sanitizeAnthropicAuth(env, 'claude', {
        launchEnv: { ANTHROPIC_AUTH_TOKEN: 'ctmw_' + '1'.repeat(32), ANTHROPIC_BASE_URL: 'https://not-loopback.example.com/r/anthropic-oauth' },
      });
      assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
      assert.equal(env.ANTHROPIC_BASE_URL, undefined);
    });

    it('strips a ctmw_-shaped token missing the /r/ path prefix', () => {
      const env = {
        ANTHROPIC_AUTH_TOKEN: 'ctmw_' + '2'.repeat(32),
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:3459/',
      };
      sanitizeAnthropicAuth(env, 'claude', {
        launchEnv: { ANTHROPIC_AUTH_TOKEN: 'ctmw_' + '2'.repeat(32), ANTHROPIC_BASE_URL: 'http://127.0.0.1:3459/' },
      });
      assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
      assert.equal(env.ANTHROPIC_BASE_URL, undefined);
    });
  });

  // The Codex/dsh half of the same rule: `CTM_WORKER_TOKEN` selects the cross-provider worker
  // strip (VLLM_API_KEY/PORTKEY_API_KEY/OPENAI_API_KEY) only when the launch supplied it.
  describe('CTM_WORKER_TOKEN worker detection', () => {
    const workerTokens = {
      CTM_WORKER_TOKEN: 'ctmw_' + '3'.repeat(32),
      VLLM_API_KEY: 'vllm-real',
      PORTKEY_API_KEY: 'pk-real',
      OPENAI_API_KEY: 'sk-openai-real',
    };

    it('cross-provider strips a launch-supplied CTM_WORKER_TOKEN (codex spawn)', () => {
      const env = { ...workerTokens };
      sanitizeAnthropicAuth(env, 'codex', { launchEnv: { CTM_WORKER_TOKEN: workerTokens.CTM_WORKER_TOKEN } });
      assert.equal(env.CTM_WORKER_TOKEN, workerTokens.CTM_WORKER_TOKEN);
      assert.equal(env.VLLM_API_KEY, undefined);
      assert.equal(env.PORTKEY_API_KEY, undefined);
      assert.equal(env.OPENAI_API_KEY, undefined);
    });

    it('does not treat an inherited CTM_WORKER_TOKEN as this launch\'s worker spawn', () => {
      const env = { ...workerTokens };
      sanitizeAnthropicAuth(env, 'codex');
      assert.equal(env.CTM_WORKER_TOKEN, workerTokens.CTM_WORKER_TOKEN);
      assert.equal(env.VLLM_API_KEY, 'vllm-real');
      assert.equal(env.PORTKEY_API_KEY, 'pk-real');
    });
  });
});
