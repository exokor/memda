#!/usr/bin/env node
'use strict';
// Prints characters at exact column positions using ANSI cursor positioning.
// Used to verify terminal column alignment after resize, tab-switch, etc.
//
// Output pattern: places digits 0-9 at columns 1, 10, 20, ..., 110, 120
// across multiple rows, creating a grid that's easy to verify programmatically.

const cols = parseInt(process.env.GRID_COLS || '120', 10);
const rows = parseInt(process.env.GRID_ROWS || '10', 10);

function moveTo(row, col) {
  process.stdout.write(`\x1b[${row};${col}H`);
}

function clearScreen() {
  process.stdout.write('\x1b[2J');
}

clearScreen();

// Header row: column markers
moveTo(1, 1);
process.stdout.write(`GRID ${cols}x${rows}`);

for (let r = 2; r <= rows + 1; r++) {
  for (let c = 1; c <= cols; c += 10) {
    moveTo(r, c);
    const digit = ((c - 1) / 10) % 10;
    // Color-code: even=green, odd=cyan
    const color = digit % 2 === 0 ? '32' : '36';
    process.stdout.write(`\x1b[${color}m${digit}\x1b[0m`);
  }
}

// Final line: marker for test verification
moveTo(rows + 3, 1);
process.stdout.write('===GRID_COMPLETE===\n');

// Keep alive — test will kill session when done
setInterval(() => {}, 60000);
setTimeout(() => process.exit(0), 120000);
