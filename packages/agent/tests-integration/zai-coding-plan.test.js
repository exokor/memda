'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  CODING_PLAN_BASE_URL,
  DEFAULT_BASE_URL,
  readOpenCodeZaiCodingPlanConfig,
  resolveZaiProviderConfig,
} = require('../llm/zai');

function withOpenCodeConfig(config, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zai-coding-plan-'));
  const configDir = path.join(dir, '.config', 'opencode');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'opencode.json'), JSON.stringify(config), 'utf8');
  try {
    return fn({ HOME: dir });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('reads Z.AI Coding Plan API key from OpenCode config without exposing direct Z.AI defaults', () => {
  withOpenCodeConfig({
    provider: {
      'zai-coding-plan': {
        options: { apiKey: 'coding-plan-key' },
      },
    },
  }, (env) => {
    const config = readOpenCodeZaiCodingPlanConfig({ env });
    assert.equal(config.apiKey, 'coding-plan-key');
    assert.equal(config.baseUrl, CODING_PLAN_BASE_URL);
    assert.match(config.source, /opencode/);
  });
});

test('uses OpenCode Z.AI Coding Plan endpoint when stored Memda key matches', () => {
  withOpenCodeConfig({
    provider: {
      'zai-coding-plan': {
        options: { apiKey: 'same-key' },
      },
    },
  }, (env) => {
    const config = resolveZaiProviderConfig({ apiKey: 'same-key' }, { env });
    assert.equal(config.apiKey, 'same-key');
    assert.equal(config.baseUrl, CODING_PLAN_BASE_URL);
    assert.match(config.authSource, /zai-coding-plan/);
  });
});

test('does not infer Coding Plan from generic ZHIPU_API_KEY alone', () => {
  const config = resolveZaiProviderConfig(
    { apiKey: 'direct-key' },
    { env: { ZHIPU_API_KEY: 'direct-key' } },
  );
  assert.equal(config.apiKey, 'direct-key');
  assert.equal(config.baseUrl, DEFAULT_BASE_URL);
  assert.equal(config.authSource, 'zai-api');
});

test('does not override an explicitly different Memda Z.AI key', () => {
  withOpenCodeConfig({
    provider: {
      'zai-coding-plan': {
        options: { apiKey: 'coding-plan-key' },
      },
    },
  }, (env) => {
    const config = resolveZaiProviderConfig({ apiKey: 'direct-key' }, { env });
    assert.equal(config.apiKey, 'direct-key');
    assert.equal(config.baseUrl, DEFAULT_BASE_URL);
    assert.equal(config.authSource, 'zai-api');
  });
});

test('explicit Z.AI base URL wins over OpenCode Coding Plan detection', () => {
  withOpenCodeConfig({
    provider: {
      'zai-coding-plan': {
        options: { apiKey: 'same-key' },
      },
    },
  }, (env) => {
    const config = resolveZaiProviderConfig({
      apiKey: 'same-key',
      baseUrl: 'https://example.test/v1',
    }, { env });
    assert.equal(config.baseUrl, 'https://example.test/v1');
    assert.equal(config.authSource, 'zai-api');
  });
});
