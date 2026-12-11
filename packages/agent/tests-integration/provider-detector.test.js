'use strict';
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const detector = require('../llm/provider-detector');

describe('ProviderDetector', () => {
  // Save and restore env vars around each test
  const ENV_KEYS = [
    'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GOOGLE_API_KEY',
    'GEMINI_API_KEY', 'MOONSHOT_API_KEY', 'ZAI_API_KEY', 'PORTKEY_API_KEY',
    'MLX_PYTHON', 'MEMDA_MLX_PYTHON', 'COUNT_FILE'
  ];
  let savedEnv;

  beforeEach(() => {
    savedEnv = {};
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    detector._resetDetectionCacheForTests?.();
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] !== undefined) {
        process.env[k] = savedEnv[k];
      } else {
        delete process.env[k];
      }
    }
    detector._resetDetectionCacheForTests?.();
  });

  describe('detectFromEnv', () => {
    it('finds ANTHROPIC_API_KEY from env', () => {
      process.env.ANTHROPIC_API_KEY = 'sk-ant-api03-abcdefghijk';
      const results = detector.detectFromEnv();
      const found = results.find(r => r.type === 'anthropic');
      assert.ok(found, 'should detect anthropic provider');
      assert.strictEqual(found.source, 'env:ANTHROPIC_API_KEY');
      assert.strictEqual(found.gateway, false);
    });

    it('finds OPENAI_API_KEY from env', () => {
      process.env.OPENAI_API_KEY = 'sk-proj-abcdefghijklmnop';
      const results = detector.detectFromEnv();
      const found = results.find(r => r.type === 'openai');
      assert.ok(found, 'should detect openai provider');
      assert.strictEqual(found.source, 'env:OPENAI_API_KEY');
      assert.strictEqual(found.gateway, false);
    });

    it('finds GOOGLE_API_KEY from env', () => {
      process.env.GOOGLE_API_KEY = 'AIzaSyB-abcdefghijklmnop';
      const results = detector.detectFromEnv();
      const found = results.find(r => r.type === 'google');
      assert.ok(found, 'should detect google provider');
      assert.strictEqual(found.source, 'env:GOOGLE_API_KEY');
    });

    it('finds MOONSHOT_API_KEY from env', () => {
      process.env.MOONSHOT_API_KEY = 'test-key-moonshot-abcdefghijklmnop';
      const results = detector.detectFromEnv();
      const found = results.find(r => r.type === 'moonshot');
      assert.ok(found, 'should detect moonshot provider');
      assert.strictEqual(found.source, 'env:MOONSHOT_API_KEY');
      assert.strictEqual(found.gateway, false);
    });

    it('finds TYPESAFE_API_KEY from env', () => {
      process.env.TYPESAFE_API_KEY = 'test-key-typesafe-abcdefghijklmnop';
      const found = detector.detectFromEnv().find(r => r.type === 'typesafe');
      assert.ok(found, 'should detect TypeSafe provider');
      assert.strictEqual(found.source, 'env:TYPESAFE_API_KEY');
      delete process.env.TYPESAFE_API_KEY;
    });

    it('finds ZAI_API_KEY from env', () => {
      process.env.ZAI_API_KEY = 'test-key-zai-abcdefghijklmnop';
      const results = detector.detectFromEnv();
      const found = results.find(r => r.type === 'zai');
      assert.ok(found, 'should detect Z.AI provider');
      assert.strictEqual(found.source, 'env:ZAI_API_KEY');
      assert.strictEqual(found.gateway, false);
    });

    it('returns empty when no keys set', () => {
      const results = detector.detectFromEnv();
      assert.strictEqual(results.length, 0);
    });

    it('masks keys to the last 4 only, no prefix', () => {
      process.env.ANTHROPIC_API_KEY = 'sk-ant-api03-abcdefghijk';
      const results = detector.detectFromEnv();
      const found = results.find(r => r.type === 'anthropic');
      assert.ok(found);
      assert.strictEqual(found.keyPreview, '\u2022\u2022\u2022\u2022hijk');
    });

    it('deduplicates by type (GOOGLE_API_KEY and GEMINI_API_KEY)', () => {
      process.env.GOOGLE_API_KEY = 'AIzaSyB-google-key-value1234';
      process.env.GEMINI_API_KEY = 'AIzaSyB-gemini-key-value5678';
      const results = detector.detectFromEnv();
      const googleResults = results.filter(r => r.type === 'google');
      assert.strictEqual(googleResults.length, 1, 'should deduplicate google type');
      // First encountered key wins
      assert.strictEqual(googleResults[0].source, 'env:GOOGLE_API_KEY');
    });

    it('reports PORTKEY_API_KEY as a gateway credential, not an Anthropic provider', () => {
      process.env.PORTKEY_API_KEY = 'unit-portkey-key';
      const providers = detector.detectFromEnv();
      const gateways = detector.detectGatewaysFromEnv();

      assert.strictEqual(providers.some(r => r.type === 'anthropic'), false);
      assert.strictEqual(providers.some(r => r.type === 'portkey'), false);
      assert.strictEqual(gateways.length, 1);
      assert.strictEqual(gateways[0].type, 'portkey');
      assert.strictEqual(gateways[0].gatewayType, 'portkey');
      assert.strictEqual(gateways[0].requiresProvider, true);
      assert.strictEqual(gateways[0].source, 'env:PORTKEY_API_KEY');
    });
  });

  describe('detectOllamaStatus', () => {
    it('returns correct structure shape', async () => {
      const status = await detector.detectOllamaStatus();
      assert.strictEqual(typeof status.installed, 'boolean');
      assert.strictEqual(typeof status.running, 'boolean');
      assert.ok(Array.isArray(status.models));
      assert.ok(status.binaryPath === null || typeof status.binaryPath === 'string');
    });
  });

  describe('recommendOllamaModel', () => {
    it('returns an object with model/label/size/tier or null', async () => {
      const rec = await detector.recommendOllamaModel();
      if (rec !== null) {
        assert.strictEqual(typeof rec.model, 'string');
        assert.strictEqual(typeof rec.label, 'string');
        assert.strictEqual(typeof rec.size, 'string');
        assert.ok(['quality', 'balanced', 'fast'].includes(rec.tier));
      }
      // null is also acceptable (not enough resources)
    });
  });

  describe('detectAll', () => {
    it('returns correct structure with detected array and setupAction', async () => {
      const result = await detector.detectAll();
      assert.ok(Array.isArray(result.detected));
      assert.ok(result.ollamaStatus != null);
      assert.ok(
        result.ollamaRecommendation === null ||
        typeof result.ollamaRecommendation === 'object'
      );
      assert.strictEqual(typeof result.setupAction, 'string');
      const validActions = [
        'auto-register-detected', 'ollama-running', 'ollama-pull-model',
        'ollama-start', 'ollama-install', 'needs-api-key'
      ];
      assert.ok(
        validActions.includes(result.setupAction),
        `setupAction "${result.setupAction}" should be one of: ${validActions.join(', ')}`
      );
    });
  });

  describe('detectMLXStatus cache', () => {
    it('shares concurrent MLX import probes and reuses the cached result', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mlx-detector-'));
      try {
        const fakePython = path.join(tmp, 'python3');
        const countFile = path.join(tmp, 'count.txt');
        fs.writeFileSync(fakePython, [
          '#!/bin/sh',
          'printf "hit\\n" >> "$COUNT_FILE"',
          'printf "ok\\n"',
          '',
        ].join('\n'));
        fs.chmodSync(fakePython, 0o755);
        process.env.MEMDA_MLX_PYTHON = fakePython;
        process.env.COUNT_FILE = countFile;
        detector._resetDetectionCacheForTests?.();

        const results = await Promise.all([
          detector.detectMLXStatus(),
          detector.detectMLXStatus(),
          detector.detectMLXStatus(),
        ]);

        assert.deepStrictEqual(results.map(r => r.installed), [true, true, true]);
        assert.strictEqual(fs.readFileSync(countFile, 'utf8').trim().split('\n').length, 1);

        const cached = await detector.detectMLXStatus();
        assert.strictEqual(cached.installed, true);
        assert.strictEqual(fs.readFileSync(countFile, 'utf8').trim().split('\n').length, 1);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });
  });
});
