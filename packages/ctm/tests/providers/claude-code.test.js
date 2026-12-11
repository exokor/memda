'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const provider = require('../../providers/claude-code');

describe('Claude Code provider', () => {
  describe('detect()', () => {
    it('detects standard "Do you want to proceed?" prompt', () => {
      const text = [
        '\u23FA Bash command',
        '  ls /tmp',
        '',
        'Do you want to proceed?',
        '',
        '1. Yes',
        '2. No',
      ].join('\n');
      assert.strictEqual(provider.detect(text), true);
    });

    it('detects Edit prompt', () => {
      const text = [
        '\u23FA Edit',
        '  file.js',
        '',
        'Do you want to make this edit to file.js?',
        '',
        '1. Yes',
        '2. No',
      ].join('\n');
      assert.strictEqual(provider.detect(text), true);
    });

    it('detects prompt with Esc anchor and long allow-all option', () => {
      const lines = [
        '\u23FA Bash command',
        '  curl -s http://localhost:3456/api/test',
        '',
        'Do you want to proceed?',
        '\u276F 1. Yes',
        "  2. Yes, and don't ask again for: curl -s http://localhost:3456/api/test",
        '  3. No',
        '',
        'Esc to cancel \u00B7 Tab to amend',
      ];
      assert.strictEqual(provider.detect(lines.join('\n')), true);
    });

    it('does NOT detect regular output', () => {
      const text = 'Running tests...\nAll 53 tests passed.\nDone.';
      assert.strictEqual(provider.detect(text), false);
    });

    it('does NOT detect Codex prompt', () => {
      const text = [
        'Would you like to run the following command?',
        '',
        '  $ ls /tmp',
        '',
        '  1. Yes, proceed (y)',
        '  2. Yes, and don\'t ask again for this tool (p)',
        '  3. No (n)',
        '',
        'Press enter to confirm or esc to cancel',
      ].join('\n');
      assert.strictEqual(provider.detect(text), false);
    });
  });

  describe('parse()', () => {
    it('extracts tool name, command, and context', () => {
      const text = [
        '\u23FA Bash command',
        '  ls /tmp',
        '',
        'Do you want to proceed?',
        '',
        '1. Yes',
        '2. No',
      ].join('\n');
      const ctx = provider.parse(text);
      assert.ok(ctx);
      assert.match(ctx.toolName, /Bash/);
      assert.match(ctx.command, /ls/);
      assert.strictEqual(ctx.providerId, 'claude-code');
      assert.strictEqual(ctx.hasAllowAll, false);
      assert.strictEqual(ctx.denyShortcut, '2');
    });

    it('detects allow-all option', () => {
      const text = [
        '\u23FA Bash command',
        '  git status',
        '',
        'Do you want to proceed?',
        '',
        '1. Yes',
        "2. Yes, and don't ask again for: git status",
        '3. No',
      ].join('\n');
      const ctx = provider.parse(text);
      assert.ok(ctx);
      assert.strictEqual(ctx.hasAllowAll, true);
      assert.strictEqual(ctx.hasScopedAllowAll, false);
      assert.strictEqual(ctx.scopedAllowShortcut, '');
      assert.strictEqual(ctx.denyShortcut, '3');
    });

    it('detects project-scoped allow option with selected option 2', () => {
      const text = [
        '\u23FA Bash command',
        '  cat packages/ctm/server.js',
        '',
        'Do you want to proceed?',
        '',
        '1. Yes',
        '\u276F 2. Yes, allow reading from packages/ctm/ from this project',
        '3. No',
        '',
        'Esc to cancel \u00B7 Tab to amend \u00B7 ctrl+e to explain',
      ].join('\n');
      const ctx = provider.parse(text);
      assert.ok(ctx);
      assert.strictEqual(ctx.hasAllowAll, true);
      assert.strictEqual(ctx.hasScopedAllowAll, true);
      assert.strictEqual(ctx.scopedAllowShortcut, '2');
      assert.strictEqual(provider.approveKeystroke(ctx), '2');
    });

    it('detects Claude Code allow-access durable option with selected option 2', () => {
      const text = [
        '\u23FA Bash command',
        "  jq -r '.[2].text' /Users/example/.claude/projects/example/tool-results/context.txt > /tmp/cp.json",
        "  jq -r 'keys' /tmp/cp.json",
        "  jq -r '.sessions | length' /tmp/cp.json",
        '',
        'Do you want to proceed?',
        '',
        '\u276F 1. Yes',
        '  2. Yes, and allow access to tmp/ and similar commands',
        '  3. No',
        '',
        'Esc to cancel \u00B7 Tab to amend',
      ].join('\n');
      const ctx = provider.parse(text);
      assert.ok(ctx);
      assert.strictEqual(ctx.hasAllowAll, true);
      assert.strictEqual(ctx.hasScopedAllowAll, true);
      assert.strictEqual(ctx.scopedAllowShortcut, '2');
      assert.strictEqual(provider.approveKeystroke(ctx), '2');
    });

    it('detects Claude Code session-scoped Claude-settings durable option', () => {
      const text = [
        '\u23FA Bash command',
        '  /config update permissions',
        '',
        'Do you want to proceed?',
        '',
        '  1. Yes',
        '\u276F 2. Yes, and allow Claude to edit its own settings for this session',
        '  3. No',
        '',
        'Esc to cancel \u00B7 Tab to amend',
      ].join('\n');
      const ctx = provider.parse(text);
      assert.ok(ctx);
      assert.strictEqual(ctx.hasAllowAll, true);
      assert.strictEqual(ctx.hasScopedAllowAll, true);
      assert.strictEqual(ctx.scopedAllowShortcut, '2');
      assert.strictEqual(provider.approveKeystroke(ctx), '2');
    });

    it('returns null for non-approval text', () => {
      assert.strictEqual(provider.parse('Just some output'), null);
    });
  });

  describe('keystrokes', () => {
    it('returns "1" for plain approve', () => {
      assert.strictEqual(provider.approveKeystroke({ hasAllowAll: false }), '1');
    });

    it('returns "2" for allow-all', () => {
      assert.strictEqual(provider.approveKeystroke({ hasAllowAll: true }), '2');
    });

    it('uses the provider-parsed No option instead of a constant menu index', () => {
      assert.strictEqual(provider.denyKeystroke({ denyShortcut: '2' }), '2');
      assert.strictEqual(provider.denyKeystroke({ denyShortcut: '3' }), '3');
      assert.strictEqual(provider.denyKeystroke({}), null);
    });

    it('requires enter', () => {
      assert.strictEqual(provider.requiresEnter, true);
    });
  });
});
