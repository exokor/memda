'use strict';
// Smoke tests for the five new providers (Cursor, Cline, Copilot, Kimi,
// OpenCode). These verify the basic detect/parse/approveKeystroke contract —
// we don't have live fixtures from each CLI, so the tests use prompts that
// match each provider's published approval UI shape.

const { test, describe } = require('node:test');
const assert = require('node:assert');
const cursor = require('../providers/cursor');
const cline = require('../providers/cline');
const copilot = require('../providers/copilot');
const kimi = require('../providers/kimi');
const opencode = require('../providers/opencode');
const claudeCode = require('../providers/claude-code');
const { detectProvider, getProvider } = require('../providers');

function checkProviderShape(p, id) {
  assert.strictEqual(p.id, id);
  assert.strictEqual(typeof p.name, 'string');
  assert.strictEqual(typeof p.detect, 'function');
  assert.strictEqual(typeof p.parse, 'function');
  assert.strictEqual(typeof p.approveKeystroke, 'function');
  assert.strictEqual(typeof p.approveAllKeystroke, 'function');
}

describe('new providers — shape', () => {
  test('cursor provider shape', () => checkProviderShape(cursor, 'cursor'));
  test('cline provider shape', () => checkProviderShape(cline, 'cline'));
  test('copilot provider shape', () => checkProviderShape(copilot, 'copilot'));
  test('kimi provider shape', () => checkProviderShape(kimi, 'kimi'));
  test('opencode provider shape', () => checkProviderShape(opencode, 'opencode'));
});

describe('new providers — registry', () => {
  test('getProvider returns each', () => {
    assert.strictEqual(getProvider('cursor'), cursor);
    assert.strictEqual(getProvider('cline'), cline);
    assert.strictEqual(getProvider('copilot'), copilot);
    assert.strictEqual(getProvider('kimi'), kimi);
    assert.strictEqual(getProvider('opencode'), opencode);
  });
});

describe('cursor provider — current "Run this command?" hotkey format', () => {
  // The real cursor-agent CLI: hotkey widget, NOT a numbered list.
  const RUN_PROMPT = [
    'Run this command?',
    'Not in allowlist: cd /work/project, git status, git fetch origin main',
    '→ Run (once) (y)',
    '  Add Shell(cd), Shell(git status), Shell(git fetch) to allowlist? (tab)',
    '  Auto-run everything (shift+tab)',
    '  Skip (esc or n)',
  ].join('\n');

  test('detects the run-command widget', () => {
    assert.ok(cursor.detect(RUN_PROMPT));
  });

  test('parse extracts the real command as a Bash tool', () => {
    const ctx = cursor.parse(RUN_PROMPT);
    assert.ok(ctx);
    assert.strictEqual(ctx.providerId, 'cursor');
    assert.strictEqual(ctx.format, 'run-command');
    // toolName must look like Bash so it gets a per-command signature and is
    // matched by Bash(...) perm_rules — NOT collapsed to one "Cursor Agent" sig.
    assert.match(ctx.toolName, /bash/i);
    assert.ok(ctx.command.includes('git status'), `command kept, got: ${ctx.command}`);
    assert.ok(!/Run \(once\)/.test(ctx.command), 'UI chrome not in command');
    assert.strictEqual(ctx.hasAllowAll, true);
  });

  test('approves with single-key "y" (run once), never widens the allowlist', () => {
    const ctx = cursor.parse(RUN_PROMPT);
    assert.strictEqual(cursor.approveKeystroke(ctx), 'y');
    // We must NOT auto-press tab/shift+tab to broaden Cursor's allowlist.
    assert.strictEqual(cursor.approveAllKeystroke(ctx), null);
  });

  test('"y" runs immediately — no Enter to confirm', () => {
    assert.strictEqual(cursor.requiresEnter, false);
  });

  test('falls back to the echoed command line when no allowlist line', () => {
    const text = [
      '$ npm run build',
      'Run this command?',
      '→ Run (once) (y)',
      '  Skip (esc or n)',
    ].join('\n');
    const ctx = cursor.parse(text);
    assert.ok(ctx);
    assert.strictEqual(ctx.command, 'npm run build');
  });

  test('does not fire on prose that merely mentions "Run (once) (y)"', () => {
    assert.strictEqual(cursor.detect('Press the option labeled Run (once) (y) to proceed.'), false);
  });
});

describe('cursor provider — legacy numbered widget (back-compat)', () => {
  test('detects numbered-widget approval', () => {
    const text = [
      'Agent wants to write to /tmp/foo.txt',
      'Do you want to proceed?',
      '1. Yes',
      '2. No',
    ].join('\n');
    assert.ok(cursor.detect(text));
  });

  test('parse fills toolName + command', () => {
    const text = [
      'Write to config.js',
      'content:',
      '  export const X = 1;',
      '',
      'Do you want to proceed?',
      '1. Yes',
      '2. No',
    ].join('\n');
    const ctx = cursor.parse(text);
    assert.ok(ctx);
    assert.strictEqual(ctx.toolName, 'Cursor Agent');
    assert.strictEqual(ctx.providerId, 'cursor');
    assert.strictEqual(ctx.format, 'numbered');
    assert.ok(ctx.command.length > 0);
  });

  test('approve uses 2 when allow-all present', () => {
    assert.strictEqual(cursor.approveKeystroke({ hasAllowAll: true }), '2');
    assert.strictEqual(cursor.approveKeystroke({ hasAllowAll: false }), '1');
  });

  test('ignores random text', () => {
    assert.strictEqual(cursor.detect('Hello, world.'), false);
  });
});

describe('cline provider', () => {
  test('detects inline [Y/n]', () => {
    const text = 'Apply this change? [Y/n]';
    assert.ok(cline.detect(text));
  });

  test('detects (y/N)', () => {
    assert.ok(cline.detect('Proceed with rm -rf dist/? (y/N)'));
  });

  test('approves with y', () => {
    assert.strictEqual(cline.approveKeystroke(), 'y');
    assert.strictEqual(cline.approveAllKeystroke(), null);
  });

  test('parses command from context above prompt', () => {
    const text = ['Run this:', '  npm test', 'Execute run this [Y/n]'].join('\n');
    const ctx = cline.parse(text);
    assert.ok(ctx);
    assert.strictEqual(ctx.providerId, 'cline');
  });
});

describe('copilot provider', () => {
  test('detects "Execute command? [Y/n]"', () => {
    assert.ok(copilot.detect('Execute command? [Y/n]'));
    assert.ok(copilot.detect('Run command [y/n]'));
  });

  test('does NOT match unrelated gh output', () => {
    assert.strictEqual(copilot.detect('gh copilot: here is a suggestion'), false);
    assert.strictEqual(copilot.detect('Usage: gh copilot [command]'), false);
  });

  test('approve returns y', () => {
    assert.strictEqual(copilot.approveKeystroke(), 'y');
  });
});

describe('kimi provider', () => {
  test('detects numbered widget', () => {
    const text = [
      'Kimi wants to edit src/index.js',
      'Do you want to proceed?',
      '1. Yes',
      '2. No',
    ].join('\n');
    assert.ok(kimi.detect(text));
    const ctx = kimi.parse(text);
    assert.ok(ctx);
    assert.strictEqual(kimi.approveKeystroke(ctx), '1');
  });

  test('detects inline [y/n]', () => {
    assert.ok(kimi.detect('Proceed? [y/n]'));
  });

  test('inline prompt approves with y', () => {
    const ctx = kimi.parse('Proceed? [y/n]');
    assert.strictEqual(kimi.approveKeystroke(ctx), 'y');
  });
});

describe('opencode provider', () => {
  test('detects "Approve/Deny" widget', () => {
    const text = [
      'Tool call: write_file(path="x.js", content="...")',
      '1. Approve',
      '2. Deny',
    ].join('\n');
    assert.ok(opencode.detect(text));
    const ctx = opencode.parse(text);
    assert.ok(ctx);
    assert.strictEqual(ctx.providerId, 'opencode');
    assert.strictEqual(opencode.approveKeystroke(ctx), '1');
  });

  test('allow-all variant → 2', () => {
    const text = [
      'Tool call: bash(cmd="ls")',
      '1. Approve',
      '2. Approve, always',
      '3. Deny',
    ].join('\n');
    const ctx = opencode.parse(text);
    assert.strictEqual(ctx.hasAllowAll, true);
    assert.strictEqual(opencode.approveKeystroke(ctx), '2');
  });

  test('does NOT match "Approve" alone without prompt', () => {
    assert.strictEqual(opencode.detect('1. Approve something'), false);
  });
});

describe('detectProvider — registry dispatches correctly', () => {
  test('claude-code wins over cursor for Claude-style prompt', () => {
    const text = [
      '  Bash command',
      '  ls -la',
      'Do you want to proceed?',
      '❯ 1. Yes',
      '  2. Yes, allow all',
      '  3. No',
    ].join('\n');
    const p = detectProvider(text);
    assert.ok(p);
    // Claude Code is before cursor in registry and matches this prompt.
    assert.strictEqual(p.id, 'claude-code');
  });

  test('opencode detected for "1. Approve"', () => {
    const text = [
      'Tool call: bash("echo hi")',
      '1. Approve',
      '2. Deny',
    ].join('\n');
    const p = detectProvider(text);
    assert.ok(p);
    assert.strictEqual(p.id, 'opencode');
  });
});

describe('claude-code — file-operation prompts (no tool header above the diff)', () => {
  // Claude's "Do you want to overwrite <file>?" renders only the diff above the
  // prompt. The parser must recognize it as a Write/Edit (not "Unknown", which
  // mis-treats the file's CODE as a shell command and skips the low-risk path).
  const overwritePrompt = [
    '   const SEP = String.fromCharCode(31);',
    "   git(cwd, ['for-each-ref', '--format=...', 'refs/heads']).catch(() => ''),",
    '   return { branches, mergedSet };',
    ' }',
    '',
    'Do you want to overwrite branch-inventory.js?',
    '❯ 1. Yes',
    '  2. Yes, allow all edits during this session (shift+tab)',
    '  3. No',
    '',
    'Esc to cancel · Tab to amend',
  ].join('\n');

  test('overwrite → Write with the file as the command', () => {
    const ctx = claudeCode.parse(overwritePrompt);
    assert.ok(ctx);
    assert.strictEqual(ctx.toolName, 'Write');
    assert.strictEqual(ctx.command, 'branch-inventory.js');
  });

  test('"make this edit to" → Edit', () => {
    const ctx = claudeCode.parse([
      'Do you want to make this edit to src/app.js?',
      '❯ 1. Yes',
      '  2. No',
      'Esc to cancel',
    ].join('\n'));
    assert.ok(ctx);
    assert.strictEqual(ctx.toolName, 'Edit');
    assert.strictEqual(ctx.command, 'src/app.js');
  });

  test('deriveFileOpTool maps verbs to operations', () => {
    assert.deepStrictEqual(claudeCode.deriveFileOpTool('Do you want to create foo.txt?'), { toolName: 'Write', command: 'foo.txt' });
    assert.strictEqual(claudeCode.deriveFileOpTool('Do you want to proceed?'), null);
  });

  test('an explicit Bash tool header is still parsed as Bash (not a file op)', () => {
    const ctx = claudeCode.parse([
      '⏺ Bash command',
      '  rm -rf build',
      'Do you want to proceed?',
      '❯ 1. Yes',
      '  2. No',
      'Esc to cancel',
    ].join('\n'));
    assert.ok(ctx);
    assert.match(ctx.toolName, /Bash/);
  });
});
