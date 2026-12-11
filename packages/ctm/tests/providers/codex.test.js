'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const provider = require('../../providers/codex');

describe('Codex provider', () => {
  describe('detect()', () => {
    it('detects Codex command approval prompt', () => {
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
      assert.strictEqual(provider.detect(text), true);
    });

    it('detects Codex edit approval prompt', () => {
      const text = [
        'Would you like to make the following edits?',
        '',
        '  src/index.js:',
        '    + import React from "react";',
        '',
        '  1. Yes, proceed (y)',
        '  2. No (n)',
        '',
        'Press enter to confirm or esc to cancel',
      ].join('\n');
      assert.strictEqual(provider.detect(text), true);
    });

    it('detects Codex permissions prompt', () => {
      const text = [
        'Would you like to grant these permissions?',
        '',
        '  Read access to /home/user/project',
        '',
        '  1. Yes, proceed (y)',
        '  2. No (n)',
        '',
        'Press enter to confirm or esc to cancel',
      ].join('\n');
      assert.strictEqual(provider.detect(text), true);
    });

    it('detects Codex MCP approval prompt', () => {
      const text = [
        'filesystem needs your approval.',
        '',
        '  Allow this MCP server to read the requested file',
        '',
        '  1. Yes, proceed (y)',
        '  2. No (n)',
        '',
        'Press enter to confirm or esc to cancel',
      ].join('\n');
      assert.strictEqual(provider.detect(text), true);
    });

    it('does NOT detect regular output', () => {
      const text = 'Running tests...\nAll 53 tests passed.\nDone.';
      assert.strictEqual(provider.detect(text), false);
    });

    it('does NOT detect Claude Code prompt', () => {
      const text = [
        '\u23FA Bash command',
        '  ls /tmp',
        '',
        'Do you want to proceed?',
        '',
        '1. Yes',
        '2. No',
        '',
        'Esc to cancel \u00B7 Tab to amend',
      ].join('\n');
      assert.strictEqual(provider.detect(text), false);
    });

    it('does NOT false-positive on "Press enter" in non-approval context', () => {
      const text = [
        'Setup complete.',
        'Press enter to confirm or esc to cancel',
      ].join('\n');
      // No question or Yes option — should NOT match
      assert.strictEqual(provider.detect(text), false);
    });
  });

  describe('parse()', () => {
    it('parses command from $ prefix line', () => {
      const text = [
        'Would you like to run the following command?',
        '',
        '  $ npm install express',
        '',
        '❯ 1. Yes, proceed (y)',
        '  2. No (n)',
        '',
        'Press enter to confirm or esc to cancel',
      ].join('\n');
      const ctx = provider.parse(text);
      assert.ok(ctx);
      assert.strictEqual(ctx.toolName, 'Bash command');
      assert.strictEqual(ctx.command, 'npm install express');
      assert.strictEqual(ctx.providerId, 'codex');
    });

    it('parses a command prompt with Reason below the question', () => {
      const text = [
        'Would you like to run the following command?',
        '',
        'Reason: Do you want to allow me to stage only the documentation hunks from example-module.js, excluding unrelated changes?',
        '',
        '  $ cat >/tmp/example.patch <<\'PATCH\'',
        '  diff --git a/example-module.js b/example-module.js',
        '  @@ -35,6 +35,7 @@',
        '',
        '  1. Yes, proceed (y)',
        '  2. No, and tell Codex what to do differently (esc)',
        '',
        'Press enter to confirm or esc to cancel',
      ].join('\n');
      const ctx = provider.parse(text);
      assert.ok(ctx);
      assert.strictEqual(ctx.toolName, 'Bash command');
      assert.match(ctx.warning, /^Reason:/);
      assert.match(ctx.command, /^cat >/);
      assert.doesNotMatch(ctx.command, /^Reason:/);
      assert.match(ctx.command, /diff --git a\/example-module\.js b\/example-module\.js/);
    });

    it('detects edit tool from question', () => {
      const text = [
        'Would you like to make the following edits?',
        '',
        '  src/index.js:',
        '    + import React from "react";',
        '',
        '  1. Yes, proceed (y)',
        '',
        'Press enter to confirm or esc to cancel',
      ].join('\n');
      const ctx = provider.parse(text);
      assert.ok(ctx);
      assert.strictEqual(ctx.toolName, 'Edit');
    });

    it('detects allow-all option', () => {
      const text = [
        'Would you like to run the following command?',
        '',
        '  $ echo hello',
        '',
        '  1. Yes, proceed (y)',
        '  2. Yes, and don\'t ask again for this command in this session (a)',
        '  3. No (n)',
        '',
        'Press enter to confirm or esc to cancel',
      ].join('\n');
      const ctx = provider.parse(text);
      assert.ok(ctx);
      assert.strictEqual(ctx.hasAllowAll, true);
      assert.strictEqual(ctx.approveShortcut, 'y');
      assert.strictEqual(ctx.approveAllShortcut, 'a');
    });

    it('extracts exec-policy amendment shortcut when Codex offers it', () => {
      const text = [
        'Do you want to approve network access to "example.com"?',
        '',
        '  This command needs network access to example.com',
        '',
        '  1. Yes, proceed (y)',
        '  2. Yes, and allow this host for this conversation (p)',
        '  3. No (n)',
        '',
        'Press enter to confirm or esc to cancel',
      ].join('\n');
      const ctx = provider.parse(text);
      assert.ok(ctx);
      assert.strictEqual(ctx.hasAllowAll, true);
      assert.strictEqual(ctx.approveAllShortcut, 'p');
    });

    it('extracts the host from a network-access prompt (single-quoted form)', () => {
      const text = [
        "Do you want to approve network access to 'example.com'?",
        'Reason: example.com is not in the allowed_domains',
        '',
        '  1. Yes just this once (y)',
        '  2. Yes allow this host for this conversation (a)',
        '  3. Yes allow this host in the future (p)',
        '  4. No (esc)',
        '',
        'Press enter to confirm or esc to cancel',
      ].join('\n');
      const ctx = provider.parse(text);
      assert.ok(ctx);
      assert.strictEqual(ctx.toolName, 'Network');
      assert.strictEqual(ctx.networkHost, 'example.com');
      // The command is the BARE host so a minted Network(<host>) rule exact-matches it.
      assert.strictEqual(ctx.command, 'example.com');
    });

    it('falls back to the Reason line when the host is only in allowed_domains text', () => {
      const text = [
        'Do you want to approve network access?',
        'Reason: example.com is not in the allowed_domains',
        '',
        '  1. Yes, proceed (y)',
        '  2. No (esc)',
        '',
        'Press enter to confirm or esc to cancel',
      ].join('\n');
      const ctx = provider.parse(text);
      assert.ok(ctx);
      assert.strictEqual(ctx.toolName, 'Network');
      assert.strictEqual(ctx.networkHost, 'example.com');
    });

    it('extracts Reason warning', () => {
      const text = [
        'Reason: This command modifies system files',
        'Would you like to run the following command?',
        '',
        '  $ chmod 644 /etc/hosts',
        '',
        '  1. Yes, proceed (y)',
        '',
        'Press enter to confirm or esc to cancel',
      ].join('\n');
      const ctx = provider.parse(text);
      assert.ok(ctx);
      assert.match(ctx.warning, /Reason/);
    });

    it('surfaces the MCP server+verb on the generic fallback (codex-mcp parser missed)', () => {
      // When the specific codex-mcp parser doesn't fire (e.g. viewport wrap drops
      // its "enter to submit" anchor), the registry falls through to this generic
      // codex parser. The "<server> needs your approval." shape carries the verb
      // only in the "Calling server.tool(" echo above — which must survive so the
      // read/write classifier can auto-approve a read like search_graph.
      const text = [
        'Calling example-mcp.search_graph({"query":"example"})',
        'example-mcp needs your approval.',
        '',
        '  1. Yes',
        '  2. No',
        '',
        'Press enter to confirm or esc to cancel',
      ].join('\n');
      const ctx = provider.parse(text);
      assert.ok(ctx);
      assert.strictEqual(ctx.toolName, 'MCP');
      assert.strictEqual(ctx.mcpServer, 'example-mcp');
      assert.strictEqual(ctx.mcpTool, 'search_graph');
      // Empty `command` is backfilled with a server.tool({}) signature so rule
      // matching has the verb instead of an empty string.
      assert.match(ctx.command, /example-mcp\.search_graph/);
    });

    it('leaves mcpServer/mcpTool empty for non-MCP prompts', () => {
      const text = [
        'Would you like to run the following command?',
        '',
        '  $ ls /tmp',
        '',
        '  1. Yes, proceed (y)',
        '',
        'Press enter to confirm or esc to cancel',
      ].join('\n');
      const ctx = provider.parse(text);
      assert.ok(ctx);
      assert.strictEqual(ctx.toolName, 'Bash command');
      assert.strictEqual(ctx.mcpServer, '');
      assert.strictEqual(ctx.mcpTool, '');
    });

    it('returns null for non-Codex text', () => {
      assert.strictEqual(provider.parse('Just some output'), null);
    });
  });

  describe('keystrokes', () => {
    it('returns "y" for plain approve', () => {
      assert.strictEqual(provider.approveKeystroke({ hasAllowAll: false, approveShortcut: 'y' }), 'y');
    });

    it('returns the parsed session-scoped shortcut when allow-all is available', () => {
      assert.strictEqual(provider.approveKeystroke({ hasAllowAll: true, approveShortcut: 'y', approveAllShortcut: 'a' }), 'a');
    });

    it('returns the parsed approve-all shortcut', () => {
      assert.strictEqual(provider.approveAllKeystroke({ hasAllowAll: true, approveAllShortcut: 'p' }), 'p');
    });

    it('returns null for approve-all when not available', () => {
      assert.strictEqual(provider.approveAllKeystroke({ hasAllowAll: false }), null);
    });

    it('does NOT require enter', () => {
      assert.strictEqual(provider.requiresEnter, false);
    });
  });

  describe('structure-anchored evidence regexes', () => {
    const widget = require('../fixtures/codex-threaded-widget');

    it('exposes questionRe/optionRe on the provider object', () => {
      assert.ok(provider.questionRe instanceof RegExp, 'questionRe must be a RegExp');
      assert.ok(provider.optionRe instanceof RegExp, 'optionRe must be a RegExp');
    });

    it('questionRe matches the threaded widget question line only once, not the footer/Reason lines', () => {
      const matches = widget.lines.filter(l => provider.questionRe.test(l));
      assert.deepStrictEqual(matches, ['Would you like to run the following command?']);
      assert.strictEqual(provider.questionRe.test(widget.lines[widget.lines.length - 1]), false);
      assert.strictEqual(provider.questionRe.test('Reason: May I read the build log inside the output directory to determine why the job failed?'), false);
    });

    it('optionRe matches all three numbered options and nothing else in the widget', () => {
      const matches = widget.lines.filter(l => provider.optionRe.test(l));
      assert.strictEqual(matches.length, 3);
    });

    it('still parses the threaded widget: correct command and allow-all shortcut', () => {
      const ctx = provider.parse(widget.text);
      assert.ok(ctx);
      assert.strictEqual(ctx.toolName, 'Bash command');
      assert.strictEqual(ctx.command, widget.lines[4].replace(/^\$\s*/, ''));
      assert.strictEqual(ctx.hasAllowAll, true);
      assert.strictEqual(ctx.approveAllShortcut, 'p');
    });
  });

  describe('threaded-widget hardening', () => {
    const widget = require('../fixtures/codex-threaded-widget');

    it('declares persistentShortcut "p" for the "don\'t ask again for commands that start with" durable option', () => {
      const ctx = provider.parse(widget.text);
      assert.ok(ctx);
      assert.strictEqual(ctx.persistentShortcut, 'p');
    });

    it('a legacy "…in the future (p)" widget still declares persistentShortcut', () => {
      const text = [
        'Would you like to run the following command?',
        '$ rm -rf /tmp/scratch',
        '1. Yes, proceed (y)',
        "2. Yes, and don't ask again for commands like this in the future (p)",
        '3. No (n)',
        'Press enter to confirm or esc to cancel',
      ].join('\n');
      const ctx = provider.parse(text);
      assert.ok(ctx);
      assert.strictEqual(ctx.persistentShortcut, 'p');
    });

    it('exposes threadLabel/environment for the threaded widget', () => {
      // `widget.text` comes from ../fixtures/codex-threaded-widget, which is a fully
      // synthetic fixture: its thread id is `00000001` (all zeros with a trailing 1,
      // same shape as the real `Agent (<8 hex>)` footer), asserted here.
      const ctx = provider.parse(widget.text);
      assert.ok(ctx);
      assert.strictEqual(ctx.threadLabel, 'Agent (00000001)');
      assert.strictEqual(ctx.environment, 'local');
    });

    it('threadLabel/environment are null on the legacy (non-threaded) footer widget', () => {
      const ctx = provider.parse(widget.legacyFooterText);
      assert.ok(ctx);
      assert.strictEqual(ctx.threadLabel, null);
      assert.strictEqual(ctx.environment, null);
    });

    it('a $-less widget never leaks Thread:/Environment: metadata into command', () => {
      // The thread id below is SYNTHETIC (zero-padded, not a capture), same shape as the
      // real footer's `Agent (8 hex)`.
      const text = [
        'Would you like to make the following edits?',
        'Thread: Agent (00000001)',
        'Environment: local',
        'Reason: Fix the failing assertion.',
        '  src/index.js:',
        '    + import React from "react";',
        '1. Yes, proceed (y)',
        '2. No (n)',
        'Press enter to confirm or esc to cancel',
      ].join('\n');
      const ctx = provider.parse(text);
      assert.ok(ctx);
      assert.strictEqual(ctx.command.includes('Thread:'), false);
      assert.strictEqual(ctx.command.includes('Environment:'), false);
      assert.strictEqual(ctx.threadLabel, 'Agent (00000001)');
      assert.strictEqual(ctx.environment, 'local');
    });
  });
});
