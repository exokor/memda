#!/usr/bin/env node
'use strict';
// Prints a 256-color chart for visual regression testing.
// Each color block is labeled with its index for easy verification.

process.stdout.write('\x1b[2J\x1b[H'); // clear + home

// Standard colors (0-7)
process.stdout.write('Standard colors (0-7):\n');
for (let i = 0; i < 8; i++) {
  process.stdout.write(`\x1b[48;5;${i}m\x1b[37m ${String(i).padStart(3)} \x1b[0m`);
}
process.stdout.write('\n');

// Bright colors (8-15)
process.stdout.write('Bright colors (8-15):\n');
for (let i = 8; i < 16; i++) {
  process.stdout.write(`\x1b[48;5;${i}m\x1b[30m ${String(i).padStart(3)} \x1b[0m`);
}
process.stdout.write('\n');

// 216 color cube (16-231)
process.stdout.write('Color cube (16-231):\n');
for (let i = 16; i < 232; i++) {
  const fg = (i - 16) % 36 < 18 ? '37' : '30';
  process.stdout.write(`\x1b[48;5;${i}m\x1b[${fg}m${String(i).padStart(4)}\x1b[0m`);
  if ((i - 15) % 12 === 0) process.stdout.write('\n');
}
process.stdout.write('\n');

// Grayscale (232-255)
process.stdout.write('Grayscale (232-255):\n');
for (let i = 232; i < 256; i++) {
  const fg = i < 244 ? '37' : '30';
  process.stdout.write(`\x1b[48;5;${i}m\x1b[${fg}m${String(i).padStart(4)}\x1b[0m`);
}
process.stdout.write('\n');

process.stdout.write('\n===COLOR_CHART_COMPLETE===\n');

// Keep alive — test will kill session when done
setInterval(() => {}, 60000);
setTimeout(() => process.exit(0), 120000);
