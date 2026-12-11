'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { detectApproval } = require('../workers/approval-patterns');
const claudeCodeProvider = require('../providers/claude-code');

// Lightweight ANSI screen emulator for tests (extracted from the former vterm-screen.js).
// Only used in this test file to verify approval detection against ANSI-parsed text.
class VTermScreen {
  constructor(rows = 60, cols = 220) {
    this.rows = rows; this.cols = cols;
    this.screen = []; this.cursorRow = 0; this.cursorCol = 0; this._pending = '';
    for (let r = 0; r < rows; r++) this.screen[r] = new Array(cols).fill(' ');
  }
  feed(chunk) {
    const data = this._pending + chunk; this._pending = ''; let i = 0;
    while (i < data.length) {
      const ch = data[i];
      if (ch === '\x1b') {
        if (i + 1 >= data.length) { this._pending = data.slice(i); return; }
        if (data[i + 1] === '[') {
          let j = i + 2;
          while (j < data.length && data.charCodeAt(j) >= 0x30 && data.charCodeAt(j) <= 0x3F) j++;
          while (j < data.length && data.charCodeAt(j) >= 0x20 && data.charCodeAt(j) <= 0x2F) j++;
          if (j >= data.length) { this._pending = data.slice(i); return; }
          const params = data.slice(i + 2, j); this._handleCSI(params, data[j]); i = j + 1;
        } else if (data[i + 1] === ']') {
          let j = i + 2;
          while (j < data.length && data[j] !== '\x07' && !(data[j] === '\x1b' && data[j + 1] === '\\')) j++;
          if (j >= data.length) { this._pending = data.slice(i); return; }
          i = (data[j] === '\x07') ? j + 1 : j + 2;
        } else if (data[i + 1] === 'P') {
          let j = i + 2;
          while (j < data.length && !(data[j] === '\x1b' && data[j + 1] === '\\') && data.charCodeAt(j) !== 0x9c) j++;
          if (j >= data.length) { this._pending = data.slice(i); return; }
          i = (data[j] === '\x1b') ? j + 2 : j + 1;
        } else if ('()*+'.includes(data[i + 1])) {
          if (i + 2 >= data.length) { this._pending = data.slice(i); return; } i += 3;
        } else { i += 2; }
      } else if (ch === '\n') {
        this.cursorRow++; if (this.cursorRow >= this.rows) { this._scrollUp(); this.cursorRow = this.rows - 1; } i++;
      } else if (ch === '\r') { this.cursorCol = 0; i++;
      } else if (ch === '\t') { this.cursorCol = Math.min(this.cols - 1, (Math.floor(this.cursorCol / 8) + 1) * 8); i++;
      } else if (ch.charCodeAt(0) < 32 || ch === '\x7f') { i++;
      } else {
        if (this.cursorCol < this.cols && this.cursorRow < this.rows && this.cursorRow >= 0) {
          this.screen[this.cursorRow][this.cursorCol] = ch; this.cursorCol++;
          if (this.cursorCol >= this.cols) { this.cursorCol = 0; this.cursorRow++; if (this.cursorRow >= this.rows) { this._scrollUp(); this.cursorRow = this.rows - 1; } }
        } i++;
      }
    }
  }
  _handleCSI(params, cmd) {
    const parts = params.replace(/^[?>=<]/, '').replace(/[ !-/]+$/, '').split(';').map(Number);
    switch (cmd) {
      case 'H': case 'f': this.cursorRow = Math.max(0, (parts[0] || 1) - 1); this.cursorCol = Math.max(0, (parts[1] || 1) - 1); break;
      case 'A': this.cursorRow = Math.max(0, this.cursorRow - (parts[0] || 1)); break;
      case 'B': this.cursorRow = Math.min(this.rows - 1, this.cursorRow + (parts[0] || 1)); break;
      case 'C': this.cursorCol = Math.min(this.cols - 1, this.cursorCol + (parts[0] || 1)); break;
      case 'D': this.cursorCol = Math.max(0, this.cursorCol - (parts[0] || 1)); break;
      case 'J': if ((parts[0] || 0) === 2) { for (let r = 0; r < this.rows; r++) this.screen[r].fill(' '); } else if ((parts[0] || 0) === 0) { this.screen[this.cursorRow].fill(' ', this.cursorCol); for (let r = this.cursorRow + 1; r < this.rows; r++) this.screen[r].fill(' '); } break;
      case 'K': if ((parts[0] || 0) === 0) this.screen[this.cursorRow].fill(' ', this.cursorCol); else if ((parts[0] || 0) === 2) this.screen[this.cursorRow].fill(' '); break;
      case 'G': this.cursorCol = Math.max(0, (parts[0] || 1) - 1); break;
      case 'd': this.cursorRow = Math.max(0, (parts[0] || 1) - 1); break;
    }
  }
  _scrollUp() { this.screen.shift(); this.screen.push(new Array(this.cols).fill(' ')); }
  getText() { return this.screen.map(row => row.join('').trimEnd()).join('\n'); }
  reset() { for (let r = 0; r < this.rows; r++) this.screen[r].fill(' '); this.cursorRow = 0; this.cursorCol = 0; this._pending = ''; }
}

// Helper: build a screen text with an approval prompt at the bottom
function approvalPrompt(tool, command, question, opts = {}) {
  const lines = [];
  if (opts.prefix) lines.push(...opts.prefix);
  lines.push(`\u23FA ${tool}`);
  lines.push(`  ${command}`);
  lines.push('');
  if (opts.warning) { lines.push(opts.warning); lines.push(''); }
  lines.push(question);
  lines.push('');
  lines.push('1. Yes');
  if (opts.allowAll) lines.push("2. Yes, and don't ask again");
  lines.push(opts.allowAll ? '3. No' : '2. No');
  return lines.join('\n');
}

// ─── VTermScreen parser ─────────────────────────────────────────────

describe('VTermScreen parser', () => {
  it('handles basic text output', () => {
    const s = new VTermScreen(10, 40);
    s.feed('Hello world');
    assert.match(s.getText(), /Hello world/);
  });

  it('handles cursor movement (CSI A/B/C/D)', () => {
    const s = new VTermScreen(10, 40);
    s.feed('ABCD');
    // Move cursor left 2, overwrite
    s.feed('\x1b[2DXY');
    const text = s.getText();
    assert.match(text, /ABXY/);
  });

  it('handles clear screen (CSI 2J)', () => {
    const s = new VTermScreen(10, 40);
    s.feed('Some text\nMore text');
    s.feed('\x1b[2J');
    const text = s.getText().replace(/\n/g, '').trim();
    assert.strictEqual(text, '');
  });

  it('handles erase line (CSI K)', () => {
    const s = new VTermScreen(10, 40);
    s.feed('Hello World');
    // Move cursor to column 6, erase to end of line
    s.feed('\x1b[1;6H\x1b[K');
    const line = s.getText().split('\n')[0];
    assert.strictEqual(line, 'Hello');
  });

  it('handles erase entire line (CSI 2K)', () => {
    const s = new VTermScreen(10, 40);
    s.feed('Hello World');
    s.feed('\x1b[2K');
    const line = s.getText().split('\n')[0];
    assert.strictEqual(line.trim(), '');
  });

  it('handles cursor absolute positioning (CSI H)', () => {
    const s = new VTermScreen(10, 40);
    s.feed('\x1b[3;5HX');
    const lines = s.getText().split('\n');
    assert.strictEqual(lines[2][4], 'X');
  });

  it('handles line wrapping at column boundary', () => {
    const s = new VTermScreen(10, 5);
    s.feed('ABCDE');
    // Next char wraps to row 1
    s.feed('F');
    const lines = s.getText().split('\n');
    assert.strictEqual(lines[0], 'ABCDE');
    assert.match(lines[1], /^F/);
  });

  it('handles scrollUp when cursor exceeds rows', () => {
    const s = new VTermScreen(3, 20);
    // Use \r\n so cursor resets to col 0 each line
    s.feed('line1\r\nline2\r\nline3\r\nline4');
    const text = s.getText();
    // line1 should be scrolled off
    assert.ok(!text.includes('line1'), 'line1 should be scrolled off');
    assert.match(text, /line2/);
    assert.match(text, /line4/);
  });

  it('handles partial ANSI sequences (buffered in _pending)', () => {
    const s = new VTermScreen(10, 40);
    s.feed('Hello');
    // Send a partial CSI sequence
    s.feed('\x1b[');
    // Complete it in the next feed
    s.feed('2DXY');
    const text = s.getText();
    assert.match(text, /HelXY/);
  });

  it('handles tab stops', () => {
    const s = new VTermScreen(10, 40);
    s.feed('A\tB');
    const line = s.getText().split('\n')[0];
    // Tab should advance to column 8
    assert.strictEqual(line[0], 'A');
    assert.strictEqual(line[8], 'B');
  });

  it('handles OSC sequences (title changes)', () => {
    const s = new VTermScreen(10, 40);
    // OSC with BEL terminator
    s.feed('\x1b]0;My Title\x07Hello');
    const text = s.getText();
    assert.match(text, /Hello/);
    assert.ok(!text.includes('My Title'));
  });

  it('handles carriage return', () => {
    const s = new VTermScreen(10, 40);
    s.feed('AAAA\rBB');
    const line = s.getText().split('\n')[0];
    assert.strictEqual(line, 'BBAA');
  });

  it('handles DCS sequences', () => {
    const s = new VTermScreen(10, 40);
    // DCS terminated by ST (ESC \)
    s.feed('\x1bPsomething\x1b\\Hello');
    assert.match(s.getText(), /Hello/);
  });

  it('handles charset designator sequences', () => {
    const s = new VTermScreen(10, 40);
    s.feed('\x1b(BHello');
    assert.match(s.getText(), /Hello/);
  });

  it('strips control chars', () => {
    const s = new VTermScreen(10, 40);
    s.feed('A\x01\x02\x03B');
    const line = s.getText().split('\n')[0];
    assert.strictEqual(line.trim(), 'AB');
  });

  it('reset clears screen and cursor', () => {
    const s = new VTermScreen(5, 10);
    s.feed('Hello\nWorld');
    s.reset();
    const text = s.getText().replace(/\n/g, '').trim();
    assert.strictEqual(text, '');
    assert.strictEqual(s.cursorRow, 0);
    assert.strictEqual(s.cursorCol, 0);
  });
});

// ─── Approval detection ─────────────────────────────────────────────

describe('Approval detection', () => {
  it('detects standard "Do you want to proceed?" prompt', () => {
    const text = approvalPrompt('Bash command', 'ls /tmp', 'Do you want to proceed?');
    assert.strictEqual(detectApproval(text), true);
  });

  it('detects "Do you want to make this edit to file.js?" prompt', () => {
    const text = approvalPrompt('Edit', 'file.js', 'Do you want to make this edit to file.js?');
    assert.strictEqual(detectApproval(text), true);
  });

  it('detects "Do you want to create file.js?" prompt', () => {
    const text = approvalPrompt('Write', '/tmp/new.js', 'Do you want to create /tmp/new.js?');
    assert.strictEqual(detectApproval(text), true);
  });

  it('detects "Do you want to overwrite file.js?" prompt', () => {
    const text = approvalPrompt('Write', '/tmp/existing.js', 'Do you want to overwrite /tmp/existing.js?');
    assert.strictEqual(detectApproval(text), true);
  });

  it('detects broad "Do you want to allow MCP server X?" via fallback', () => {
    const text = approvalPrompt('MCP', 'server-x', 'Do you want to allow MCP server X to access files?');
    assert.strictEqual(detectApproval(text), true);
  });

  it('detects broad "Do you want to run this agent?" via fallback', () => {
    const text = approvalPrompt('Agent', 'research', 'Do you want to run this agent?');
    assert.strictEqual(detectApproval(text), true);
  });

  it('does NOT detect stale approval in scrollback (proximity check)', () => {
    // Old approval at top, then lots of output, no "1. Yes" near bottom
    const lines = [
      'Do you want to proceed?',
      '',
      '1. Yes',
      '2. No',
      '',
    ];
    // Add many lines of output after the old approval
    for (let i = 0; i < 30; i++) lines.push(`Output line ${i}`);
    const text = lines.join('\n');
    assert.strictEqual(detectApproval(text), false);
  });

  it('detects approval after screen clear (CSI 2J + new prompt)', () => {
    const s = new VTermScreen(20, 80);
    // First put some stale content
    s.feed('Old content line 1\nOld content line 2\n');
    // Clear screen
    s.feed('\x1b[2J\x1b[H');
    // Now feed a fresh approval prompt
    const promptText = [
      '\u23FA Bash command\r\n',
      '  ls /tmp\r\n',
      '\r\n',
      'Do you want to proceed?\r\n',
      '\r\n',
      '1. Yes\r\n',
      '2. No\r\n',
    ].join('');
    s.feed(promptText);
    assert.strictEqual(detectApproval(s.getText()), true);
  });

  it('detects back-to-back approvals without screen reset', () => {
    const s = new VTermScreen(30, 80);
    // First approval
    s.feed([
      '\u23FA Bash command\r\n',
      '  ls /tmp\r\n',
      '\r\n',
      'Do you want to proceed?\r\n',
      '\r\n',
      '1. Yes\r\n',
      '2. No\r\n',
    ].join(''));
    assert.strictEqual(detectApproval(s.getText()), true);

    // Simulate: approval accepted, tool runs, new output, then second approval
    s.feed([
      '\r\n',
      'file1.txt  file2.txt\r\n',
      '\r\n',
      '\u23FA Bash command\r\n',
      '  cat /tmp/file1.txt\r\n',
      '\r\n',
      'Do you want to proceed?\r\n',
      '\r\n',
      '1. Yes\r\n',
      '2. No\r\n',
    ].join(''));
    assert.strictEqual(detectApproval(s.getText()), true);
  });

  it('handles approval prompt split across PTY chunks', () => {
    const s = new VTermScreen(20, 80);
    // First chunk: tool header + command
    s.feed('\u23FA Bash command\r\n  ls /tmp\r\n\r\n');
    // Second chunk: the question + options
    s.feed('Do you want to proceed?\r\n\r\n1. Yes\r\n2. No\r\n');
    assert.strictEqual(detectApproval(s.getText()), true);
  });

  it('does NOT false-positive on code containing "1. Yes" text', () => {
    // Code output that mentions "1. Yes" but no "Do you want to..." question nearby
    const text = [
      'Running tests...',
      'Test results:',
      '  1. Yes - login works',
      '  2. No - signup fails',
      '  3. Yes - dashboard loads',
      'Done.',
      'All tests passed.',
      'Session complete.',
    ].join('\n');
    assert.strictEqual(detectApproval(text), false);
  });

  it('does NOT false-positive on "Do you want to" in LLM output without "1. Yes"', () => {
    const text = [
      'Claude says:',
      'Do you want to proceed with the refactoring?',
      'I recommend starting with the database layer.',
      'Let me know if you have questions.',
      '',
      'Session idle.',
    ].join('\n');
    assert.strictEqual(detectApproval(text), false);
  });

  it('does NOT false-positive on "Do you want to" + "1. Yesterday" (partial Yes match)', () => {
    const text = [
      'Analysis of user preferences:',
      'Do you want to see the detailed breakdown?',
      'Results:',
      '1. Yesterday the metrics improved by 20%',
      '2. No significant change today',
    ].join('\n');
    assert.strictEqual(detectApproval(text), false);
  });

  it('does NOT false-positive on "21. Yes" (number prefix)', () => {
    const text = [
      'Do you want to review the test results?',
      '20. Maybe later',
      '21. Yes please',
      '22. No thanks',
    ].join('\n');
    assert.strictEqual(detectApproval(text), false);
  });

  it('detects approval with ❯ cursor prefix on "1. Yes" (Claude Code selection indicator)', () => {
    // Claude Code renders "❯ 1. Yes" when the option is highlighted/selected
    const text = [
      '\u23FA Bash command',
      '  grep -o \'stuff\' /some/long/path/file.txt 2>/dev/null',
      '',
      'Command contains consecutive quote characters at word start (potential obfuscation)',
      '',
      'Do you want to proceed?',
      '',
      '\u276F 1. Yes',
      '  2. No',
      '',
      'Esc to cancel \u00B7 Tab to amend',
    ].join('\n');
    assert.strictEqual(detectApproval(text), true);
  });

  it('detects approval with bullet/arrow prefix on "1. Yes"', () => {
    // Various Unicode prefixes that might appear
    const text = [
      'Do you want to proceed?',
      '',
      '> 1. Yes',
      '  2. No',
    ].join('\n');
    assert.strictEqual(detectApproval(text), true);
  });

  it('detects approval with long multi-line allow-all option (option 2 echoes full command)', () => {
    // When the allow-all option repeats a long multi-line command, "1. Yes"
    // gets pushed far from the bottom. The "Esc to cancel" anchor handles this.
    const text = [
      '\u23FA Bash command',
      '  # Test 11: Similar prompts',
      '  curl -s "http://localhost:4693/api/similar?text=help+me+debug" | python3 -c "',
      '  import sys,json',
      '  d=json.load(sys.stdin)',
      '  results = d.get(\'results\', [])',
      '  print(f\'  Similar prompts: {len(results)}\')',
      '  for r in results[:3]:',
      '      print(f\'    [{r.get("type","?")}] score={r.get("score","?")}\')',
      '  " 2>&1',
      '  Test: Similar prompts API',
      '',
      'Do you want to proceed?',
      '\u276F 1. Yes',
      '  2. Yes, and don\'t ask again for: # Test 11: Similar prompts',
      '                                    curl -s "http://localhost:4693/api/similar?text=help+me+debug" |',
      '                                    python3 -c "',
      '                                    import sys,json',
      '                                    d=json.load(sys.stdin)',
      '                                    results = d.get(\'results\', [])',
      '                                    print(f\'  Similar prompts: {len(results)}\')',
      '                                    for r in results[:3]:',
      '                                        print(f\'    [{r.get("type","?")}] score={r.get("score","?")}\')',
      '                                    " 2>&1',
      '  3. No',
      '',
      'Esc to cancel \u00B7 Tab to amend',
    ].join('\n');
    assert.strictEqual(detectApproval(text), true);
  });

  it('treats Claude Code "Yes, allow ... for this project" as the durable approval option', () => {
    const text = [
      '\u23FA Bash command',
      '  cat packages/ctm/server.js',
      '',
      'Do you want to proceed?',
      '  1. Yes',
      '\u276F 2. Yes, allow reading from packages/ctm/ from this project',
      '  3. No',
      '',
      'Esc to cancel \u00B7 Tab to amend \u00B7 ctrl+e to explain',
    ].join('\n');

    const ctx = claudeCodeProvider.parse(text);
    assert.ok(ctx, 'expected Claude Code provider to parse the approval prompt');
    assert.strictEqual(ctx.hasAllowAll, true);
    assert.strictEqual(claudeCodeProvider.approveKeystroke(ctx), '2');
  });

  it('detects approval with VTermScreen ANSI color codes', () => {
    const s = new VTermScreen(20, 80);
    // SGR (color) codes are ignored by VTermScreen but the text should still work
    s.feed('\x1b[1;34m\u23FA Bash command\x1b[0m\r\n');
    s.feed('  \x1b[32mls /tmp\x1b[0m\r\n\r\n');
    s.feed('Do you want to proceed?\r\n\r\n');
    s.feed('\x1b[1m1. Yes\x1b[0m\r\n2. No\r\n');
    assert.strictEqual(detectApproval(s.getText()), true);
  });
});
