'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { isCodexCommand, sanitizeOpenAiAuth } = require('../lib/sanitize-openai-auth');

describe('sanitizeOpenAiAuth', () => {
  let origOptOut;

  beforeEach(() => {
    origOptOut = process.env.CTM_KEEP_OPENAI_ENV_FOR_CODEX;
    delete process.env.CTM_KEEP_OPENAI_ENV_FOR_CODEX;
  });

  afterEach(() => {
    if (origOptOut !== undefined) process.env.CTM_KEEP_OPENAI_ENV_FOR_CODEX = origOptOut;
    else delete process.env.CTM_KEEP_OPENAI_ENV_FOR_CODEX;
  });

  it('strips env-injected OpenAI auth when cmd is codex', () => {
    const env = {
      OPENAI_API_KEY: 'test-openai-key-stale',
      OPENAI_BASE_URL: 'https://gateway.example.test/v1',
      OTHER: 'kept',
    };
    sanitizeOpenAiAuth(env, 'codex');
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.OPENAI_BASE_URL, undefined);
    assert.equal(env.OTHER, 'kept');
  });

  it('matches full Codex paths and commands with args', () => {
    for (const cmd of ['/opt/homebrew/bin/codex', 'codex resume abc']) {
      const env = { OPENAI_API_KEY: 'test-openai-key-stale' };
      sanitizeOpenAiAuth(env, cmd);
      assert.equal(env.OPENAI_API_KEY, undefined, `${cmd}: should strip OpenAI env`);
    }
  });

  it('does not strip for non-Codex commands', () => {
    for (const cmd of ['claude', 'gemini', 'bash', 'opencode', 'mycodex']) {
      const env = {
        OPENAI_API_KEY: 'test-openai-key-real',
        OPENAI_BASE_URL: 'https://api.openai.com/v1',
      };
      sanitizeOpenAiAuth(env, cmd);
      assert.equal(env.OPENAI_API_KEY, 'test-openai-key-real', `${cmd}: API key should be preserved`);
      assert.equal(env.OPENAI_BASE_URL, 'https://api.openai.com/v1', `${cmd}: base URL should be preserved`);
    }
  });

  it('respects CTM_KEEP_OPENAI_ENV_FOR_CODEX opt-out', () => {
    process.env.CTM_KEEP_OPENAI_ENV_FOR_CODEX = '1';
    const env = {
      OPENAI_API_KEY: 'test-openai-key-real',
      OPENAI_BASE_URL: 'https://gateway.example.test/v1',
    };
    sanitizeOpenAiAuth(env, 'codex');
    assert.equal(env.OPENAI_API_KEY, 'test-openai-key-real');
    assert.equal(env.OPENAI_BASE_URL, 'https://gateway.example.test/v1');
  });

  it('returns the env object for chaining', () => {
    const env = { OTHER: 'x' };
    const result = sanitizeOpenAiAuth(env, 'codex');
    assert.equal(result, env);
  });
});

describe('isCodexCommand', () => {
  it('matches only the Codex executable name', () => {
    assert.equal(isCodexCommand('codex'), true);
    assert.equal(isCodexCommand('/opt/homebrew/bin/codex'), true);
    assert.equal(isCodexCommand('codex resume abc'), true);
    assert.equal(isCodexCommand('mycodex'), false);
    assert.equal(isCodexCommand('claude'), false);
  });
});
