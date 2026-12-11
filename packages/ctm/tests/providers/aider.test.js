'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const provider = require('../../providers/aider');

describe('Aider provider', () => {
  describe('detect()', () => {
    it('detects Run shell command? (Y)es/(N)o prompt', () => {
      const text = [
        '> echo hello world',
        '',
        'Run shell command? (Y)es/(N)o [Yes]:',
      ].join('\n');
      assert.strictEqual(provider.detect(text), true);
    });

    it('detects prompt with (D)on\'t ask again option', () => {
      const text = [
        '> npm test',
        '',
        'Run shell command? (Y)es/(N)o/(D)on\'t ask again [Yes]:',
      ].join('\n');
      assert.strictEqual(provider.detect(text), true);
    });

    it('does NOT detect regular output', () => {
      assert.strictEqual(provider.detect('Running tests...\nDone.'), false);
    });

    it('does NOT detect Claude Code prompt', () => {
      const text = [
        'Do you want to proceed?',
        '',
        '1. Yes',
        '2. No',
      ].join('\n');
      assert.strictEqual(provider.detect(text), false);
    });

    it('does NOT false-positive on stale prompt in scrollback', () => {
      const lines = ['Run shell command? (Y)es/(N)o [Yes]:'];
      for (let i = 0; i < 20; i++) lines.push(`Output line ${i}`);
      assert.strictEqual(provider.detect(lines.join('\n')), false);
    });
  });

  describe('parse()', () => {
    it('extracts context above prompt', () => {
      const text = [
        '> npm install express',
        '',
        'Run shell command? (Y)es/(N)o [Yes]:',
      ].join('\n');
      const ctx = provider.parse(text);
      assert.ok(ctx);
      assert.strictEqual(ctx.providerId, 'aider');
      assert.strictEqual(ctx.hasAllowAll, false);
      assert.match(ctx.command, /npm/);
    });

    it('detects don\'t ask again option', () => {
      const text = [
        '> npm test',
        '',
        'Run shell command? (Y)es/(N)o/(D)on\'t ask again [Yes]:',
      ].join('\n');
      const ctx = provider.parse(text);
      assert.ok(ctx);
      assert.strictEqual(ctx.hasAllowAll, true);
    });

    it('returns null for non-prompt text', () => {
      assert.strictEqual(provider.parse('Just output'), null);
    });
  });

  describe('keystrokes', () => {
    it('returns "y" for plain approve', () => {
      assert.strictEqual(provider.approveKeystroke({ hasAllowAll: false }), 'y');
    });

    it('returns "d" when allow-all available', () => {
      assert.strictEqual(provider.approveKeystroke({ hasAllowAll: true }), 'd');
    });

    it('returns "d" for don\'t ask again', () => {
      assert.strictEqual(provider.approveAllKeystroke({ hasAllowAll: true }), 'd');
    });

    it('returns null when no allow-all available', () => {
      assert.strictEqual(provider.approveAllKeystroke({ hasAllowAll: false }), null);
    });

    it('requires enter', () => {
      assert.strictEqual(provider.requiresEnter, true);
    });
  });
});
