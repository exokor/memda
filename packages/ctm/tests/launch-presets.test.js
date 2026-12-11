'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert');
const { resolveFallback, isEarlyExit, EARLY_EXIT_WINDOW_MS, PRESETS } = require('../lib/launch-presets');

describe('launch-presets.resolveFallback', () => {
  test('claude --resume <id> → strip flag + value', () => {
    const r = resolveFallback('claude', ['--resume', 'abc-123']);
    assert.ok(r);
    assert.strictEqual(r.presetId, 'claude-strip-resume');
    assert.deepStrictEqual(r.fallbackArgs, []);
  });

  test('claude --resume <id> --model sonnet → keep model, strip resume', () => {
    const r = resolveFallback('/usr/local/bin/claude', ['--resume', 'abc', '--model', 'sonnet-3-7']);
    assert.ok(r);
    assert.deepStrictEqual(r.fallbackArgs, ['--model', 'sonnet-3-7']);
  });

  test('claude --continue → strip --continue', () => {
    const r = resolveFallback('claude', ['--continue']);
    assert.ok(r);
    assert.strictEqual(r.presetId, 'claude-strip-continue');
    assert.deepStrictEqual(r.fallbackArgs, []);
  });

  test('codex --thread <id> → strip', () => {
    const r = resolveFallback('codex', ['--thread', 'thread-xyz']);
    assert.ok(r);
    assert.strictEqual(r.presetId, 'codex-strip-thread');
    assert.deepStrictEqual(r.fallbackArgs, []);
  });

  test('codex resume → fresh codex', () => {
    const r = resolveFallback('codex', ['resume']);
    assert.ok(r);
    assert.strictEqual(r.presetId, 'codex-strip-resume-flag');
    assert.deepStrictEqual(r.fallbackArgs, []);
  });

  test('codex resume <thread> → remove the subcommand and its thread value', () => {
    const r = resolveFallback('codex', ['resume', 'example-old-thread', '--model', 'example-model-sol']);
    assert.ok(r);
    assert.strictEqual(r.presetId, 'codex-strip-resume-flag');
    assert.deepStrictEqual(r.fallbackArgs, ['--model', 'example-model-sol']);
  });

  test('gemini --session id → strip', () => {
    const r = resolveFallback('gemini', ['--session', 'sess-1']);
    assert.ok(r);
    assert.deepStrictEqual(r.fallbackArgs, []);
  });

  test('aider --restore-chat-history → strip', () => {
    const r = resolveFallback('aider', ['--restore-chat-history']);
    assert.ok(r);
    assert.deepStrictEqual(r.fallbackArgs, []);
  });

  test('no match → null', () => {
    assert.strictEqual(resolveFallback('claude', []), null);
    assert.strictEqual(resolveFallback('bash', ['-c', 'echo hi']), null);
    assert.strictEqual(resolveFallback('codex', ['--model', 'gpt-5']), null);
  });

  test('unknown cmd returns null even with known flags', () => {
    assert.strictEqual(resolveFallback('mycli', ['--resume', 'x']), null);
  });

  test('non-array args handled safely', () => {
    assert.strictEqual(resolveFallback('claude', null), null);
    assert.strictEqual(resolveFallback('claude', undefined), null);
  });

  test('no-op fallback is rejected', () => {
    // If a preset matched but produced the same args, resolveFallback returns null
    // (resolveFallback has a length+every equality check).
    // Direct test: unknown flag to claude yields no fallback.
    assert.strictEqual(resolveFallback('claude', ['--unknown']), null);
  });
});

describe('launch-presets.isEarlyExit', () => {
  test('exits within window → early', () => {
    const createdAt = Date.now() - 2000;
    assert.strictEqual(isEarlyExit({ createdAt, exitedAt: Date.now() }), true);
  });

  test('exits after window → not early', () => {
    const createdAt = Date.now() - 60_000;
    assert.strictEqual(isEarlyExit({ createdAt, exitedAt: Date.now() }), false);
  });

  test('missing createdAt → not early', () => {
    assert.strictEqual(isEarlyExit({}), false);
  });

  test('EARLY_EXIT_WINDOW_MS is 10 seconds', () => {
    assert.strictEqual(EARLY_EXIT_WINDOW_MS, 10_000);
  });
});

describe('launch-presets.PRESETS catalog', () => {
  test('every preset has required fields', () => {
    for (const p of PRESETS) {
      assert.ok(p.id);
      assert.strictEqual(typeof p.match, 'function');
      assert.strictEqual(typeof p.apply, 'function');
      assert.ok(p.reason);
    }
  });
});
