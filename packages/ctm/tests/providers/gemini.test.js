'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const provider = require('../../providers/gemini');

describe('Gemini CLI provider', () => {
  describe('detect()', () => {
    it('detects inline Approve? (y/n/always) prompt', () => {
      const text = [
        'I want to create a file at /tmp/test.txt',
        '',
        'Approve? (y/n/always)',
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
        '',
        'Esc to cancel',
      ].join('\n');
      assert.strictEqual(provider.detect(text), false);
    });

    it('does NOT false-positive on stale prompt in scrollback', () => {
      const lines = ['Approve? (y/n/always)'];
      for (let i = 0; i < 20; i++) lines.push(`Output line ${i}`);
      assert.strictEqual(provider.detect(lines.join('\n')), false);
    });
  });

  describe('parse()', () => {
    it('extracts context above prompt', () => {
      const text = [
        'I want to run: ls /tmp',
        '',
        'Approve? (y/n/always)',
      ].join('\n');
      const ctx = provider.parse(text);
      assert.ok(ctx);
      assert.strictEqual(ctx.providerId, 'gemini');
      assert.strictEqual(ctx.hasAllowAll, true);
      assert.match(ctx.command, /ls/);
    });

    it('returns null for non-prompt text', () => {
      assert.strictEqual(provider.parse('Just output'), null);
    });
  });

  describe('keystrokes', () => {
    it('returns "y" for plain approve', () => {
      assert.strictEqual(provider.approveKeystroke({ hasAllowAll: false }), 'y');
    });

    it('returns "always" when allow-all available', () => {
      assert.strictEqual(provider.approveKeystroke({ hasAllowAll: true }), 'always');
    });

    it('approveAllKeystroke returns "always"', () => {
      assert.strictEqual(provider.approveAllKeystroke({}), 'always');
    });

    it('requires enter', () => {
      assert.strictEqual(provider.requiresEnter, true);
    });
  });
});
