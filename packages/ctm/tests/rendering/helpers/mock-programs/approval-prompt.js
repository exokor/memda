#!/usr/bin/env node
'use strict';
// Simple approval-style prompt for rendering tests.
// Prints formatted output simulating an approval prompt, waits for input.

function write(data) {
  process.stdout.write(data);
}

write('\x1b[1m\u23FA Bash command\x1b[0m\r\n');
write('  ls /tmp\r\n');
write('\r\n');
write('Do you want to proceed?\r\n');
write('\r\n');
write('1. Yes\r\n');
write('2. No\r\n');
write('\r\n===APPROVAL_PROMPT_READY===\r\n');

// Listen for input on stdin (works in PTY without raw mode)
process.stdin.resume();
process.stdin.on('data', (data) => {
  const ch = data.toString().trim();
  if (ch === '1' || ch === '2') {
    write(`\r\nReceived: ${ch}\r\n`);
    write('  file1.txt  file2.txt  file3.txt\r\n');
    write('\r\n===APPROVAL_DONE===\r\n');
  }
});

// Keep alive
setInterval(() => {}, 60000);
setTimeout(() => process.exit(0), 120000);
