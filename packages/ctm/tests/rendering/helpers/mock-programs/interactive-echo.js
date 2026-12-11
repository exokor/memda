#!/usr/bin/env node
// Mock interactive program: echoes stdin lines with a known prompt marker.
// Designed for Playwright tests that need real keyboard input validation.
// Uses raw mode to disable PTY echo — we control all output ourselves.
'use strict';

process.stdout.write('===ECHO_READY===\n');
process.stdout.write('echo> ');

// Enable raw mode to disable PTY line discipline (echo, line buffering)
if (process.stdin.isTTY) {
  process.stdin.setRawMode(true);
}
process.stdin.setEncoding('utf8');
process.stdin.resume();

let buf = '';
process.stdin.on('data', (chunk) => {
  for (const ch of chunk) {
    if (ch === '\r' || ch === '\n') {
      process.stdout.write('\r\n');
      if (buf.trim()) {
        process.stdout.write('OUTPUT: ' + buf.trim() + '\r\n');
      }
      buf = '';
      process.stdout.write('echo> ');
    } else if (ch === '\x03') {
      // Ctrl+C — print marker and reset
      process.stdout.write('^C\r\n');
      process.stdout.write('CANCELLED\r\n');
      buf = '';
      process.stdout.write('echo> ');
    } else if (ch === '\x7f' || ch === '\b') {
      // Backspace
      if (buf.length > 0) {
        buf = buf.slice(0, -1);
        process.stdout.write('\b \b'); // erase character visually
      }
    } else if (ch >= ' ') {
      // Printable characters only
      buf += ch;
      process.stdout.write(ch);
    }
  }
});

// Keep alive
setInterval(() => {}, 60000);
setTimeout(() => process.exit(0), 120000);
