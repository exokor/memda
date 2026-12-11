'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { detectProvider, getProvider, detectApprovalWithProvider, providers } = require('../../providers');

describe('Provider registry', () => {
  it('exports the known provider set', () => {
    assert.ok(providers.length >= 5);
    const ids = providers.map(p => p.id);
    assert.ok(ids.includes('claude-code'));
    assert.ok(ids.includes('codex-mcp'));
    assert.ok(ids.includes('codex'));
    assert.ok(ids.includes('gemini'));
    assert.ok(ids.includes('amazon-q'));
    assert.ok(ids.includes('aider'));
    assert.ok(ids.includes('cursor'));
    assert.ok(ids.includes('cline'));
    assert.ok(ids.includes('copilot'));
    assert.ok(ids.includes('kimi'));
    assert.ok(ids.includes('opencode'));
  });

  it('getProvider returns provider by ID', () => {
    const cc = getProvider('claude-code');
    assert.ok(cc);
    assert.strictEqual(cc.id, 'claude-code');
  });

  it('getProvider returns null for unknown ID', () => {
    assert.strictEqual(getProvider('unknown-cli'), null);
  });

  describe('detectProvider()', () => {
    it('detects Claude Code prompt', () => {
      const text = [
        '\u23FA Bash command',
        '  ls /tmp',
        '',
        'Do you want to proceed?',
        '',
        '1. Yes',
        '2. No',
      ].join('\n');
      const p = detectProvider(text);
      assert.ok(p);
      assert.strictEqual(p.id, 'claude-code');
    });

    it('detects Codex prompt', () => {
      const text = [
        'Would you like to run the following command?',
        '',
        '  $ ls /tmp',
        '',
        '  1. Yes, proceed (y)',
        '  2. No (n)',
        '',
        'Press enter to confirm or esc to cancel',
      ].join('\n');
      const p = detectProvider(text);
      assert.ok(p);
      assert.strictEqual(p.id, 'codex');
    });

    it('detects Codex MCP permission form', () => {
      const text = [
        'Calling memda.memda_memory_status({})',
        '',
        'Field 1/1 (1 required unanswered)',
        'Allow the memda MCP server to run tool "memda_memory_status"?',
        '1. Allow',
        '› 2. Allow for this session',
        '3. Always allow',
        '4. Cancel',
        'enter to submit | esc to cancel',
      ].join('\n');
      const p = detectProvider(text);
      assert.ok(p);
      assert.strictEqual(p.id, 'codex-mcp');
    });

    it('detects Gemini prompt', () => {
      const text = [
        'I want to create a file',
        '',
        'Approve? (y/n/always)',
      ].join('\n');
      const p = detectProvider(text);
      assert.ok(p);
      assert.strictEqual(p.id, 'gemini');
    });

    it('detects Amazon Q prompt', () => {
      const text = [
        'Running command',
        '',
        'Allow this action? [y/n/t]',
      ].join('\n');
      const p = detectProvider(text);
      assert.ok(p);
      assert.strictEqual(p.id, 'amazon-q');
    });

    it('detects Aider prompt', () => {
      const text = [
        '> npm test',
        '',
        'Run shell command? (Y)es/(N)o [Yes]:',
      ].join('\n');
      const p = detectProvider(text);
      assert.ok(p);
      assert.strictEqual(p.id, 'aider');
    });

    it('returns null for non-approval text', () => {
      assert.strictEqual(detectProvider('Just some terminal output\nDone.'), null);
    });
  });

  describe('detectApprovalWithProvider()', () => {
    it('returns detected=true with providerId for matching text', () => {
      const text = [
        '\u23FA Bash command',
        '  ls /tmp',
        '',
        'Do you want to proceed?',
        '',
        '1. Yes',
        '2. No',
      ].join('\n');
      const result = detectApprovalWithProvider(text);
      assert.strictEqual(result.detected, true);
      assert.strictEqual(result.providerId, 'claude-code');
    });

    it('returns detected=false with null providerId for non-matching text', () => {
      const result = detectApprovalWithProvider('Just output');
      assert.strictEqual(result.detected, false);
      assert.strictEqual(result.providerId, null);
    });
  });

  describe('provider priority (Claude Code over weaker signals)', () => {
    it('Claude Code is checked before Gemini for ambiguous text', () => {
      // Text that could theoretically match both — Claude Code should win
      const text = [
        '\u23FA Bash command',
        '  ls /tmp',
        '',
        'Do you want to proceed?',
        '',
        '1. Yes',
        '2. No',
      ].join('\n');
      const p = detectProvider(text);
      assert.strictEqual(p.id, 'claude-code');
    });
  });
});
