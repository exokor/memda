'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const provider = require('../../providers/amazon-q');

describe('Amazon Q provider', () => {
  describe('detect()', () => {
    it('detects inline Allow this action? [y/n/t] prompt', () => {
      const text = [
        'I want to execute: rm -rf /tmp/old',
        '',
        'Allow this action? [y/n/t]',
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
      const lines = ['Allow this action? [y/n/t]'];
      for (let i = 0; i < 20; i++) lines.push(`Output line ${i}`);
      assert.strictEqual(provider.detect(lines.join('\n')), false);
    });
  });

  describe('parse()', () => {
    it('extracts context above prompt', () => {
      const text = [
        'Running: ls /home',
        '',
        'Allow this action? [y/n/t]',
      ].join('\n');
      const ctx = provider.parse(text);
      assert.ok(ctx);
      assert.strictEqual(ctx.providerId, 'amazon-q');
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

    it('returns "t" for trust when allow-all available', () => {
      assert.strictEqual(provider.approveKeystroke({ hasAllowAll: true }), 't');
    });

    it('approveAllKeystroke returns "t"', () => {
      assert.strictEqual(provider.approveAllKeystroke({}), 't');
    });

    it('requires enter', () => {
      assert.strictEqual(provider.requiresEnter, true);
    });
  });
});
